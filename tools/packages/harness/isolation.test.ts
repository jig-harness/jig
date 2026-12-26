// What a managed agent's isolation holds, against the real one: an agent in
// it cannot reach what belongs to the person or the host, although the same
// agent outside can; an environment that breaks one property is refused by
// the property's name before the agent starts; and git works in it without
// touching the repository.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { lookup } from "node:dns/promises";
import { createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import type { TestPostgres } from "../../../packages/protocol/src/contract/entry.ts";
import {
  expectSpawnExit,
  expectSpawnExited,
  expectSpawnKilled,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { availableTestPostgres } from "../../../packages/dispatcher/src/host/test-postgres.ts";
import { eventually } from "../dispatcher-host-fixture.ts";
import { gitDirs } from "../../../packages/harness/src/checkout.ts";
import {
  type Expected,
  GATEWAY,
  identityAt,
  UNRELATED,
} from "../../../packages/harness/src/isolation-check.ts";
import {
  type Isolation,
  isolate,
  isolationRefusal,
} from "../../../packages/harness/src/isolation.ts";
import { askGateway } from "../../../packages/harness/src/model-gateway.ts";
import { removeWritten } from "../../../packages/harness/src/paths.ts";
import type { ToolId } from "../../../packages/harness/src/tools.ts";
import type { Try } from "./agent-program.ts";
import { git } from "./git-fixture.ts";
import { skipsIsolation } from "./isolated-host.ts";
import {
  agentEvent,
  agentLog,
  conflictPlan,
  Dispatcher,
  handshake,
  message,
  newAttempt,
  planAgent,
  USAGE_LINE,
} from "./session.ts";
import {
  type Home,
  homeEnv,
  installInto,
  runProgram,
  SIGN_IN,
  startSuite,
  type Suite,
} from "./suite.ts";

const SECRET = "secret-of-the-person";
const PUSH = "/acme/app.git/info/refs?service=git-receive-pack";

describe.skipIf(skipsIsolation("isolation"))("an isolated agent", () => {
  let suite: Suite;
  let installed: Home;
  beforeAll(async () => {
    suite = await startSuite({ managed: true });
    const made = await installInto(suite, "isolated", suite.release, {
      tools: ["claude-code", "codex"],
    });
    expectSpawnExit(made.ran, 0, "jig install");
    installed = made;
  }, 60_000);
  afterAll(() => suite?.stop());

  const write = (path: string, text: string): string => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };

  /** Sends one conflict order, and gives the answer to it and how the session ended. */
  async function order(
    name: string,
    env: Record<string, string> = {},
    execution: Record<string, unknown> = {},
  ) {
    const attempt = newAttempt(suite, name);
    const session = new Dispatcher(suite, installed, attempt.root, env);
    await session.send(handshake(installed, true));
    expect(await session.next()).toMatchObject({ kind: "harness.handshake" });
    await session.send(attempt.order({}, execution));
    const first = await session.next();
    if (first?.kind !== "worker.evidence.refresh")
      return {
        ...{ answer: first, ran: await session.ended() },
        root: attempt.root,
      };
    await session.send({
      ...message("worker.evidence.updated", {
        workId: "w7",
        attempt: 3,
        snapshot: attempt.deliver("again.json"),
      }),
      replyTo: first.id,
    });
    return {
      ...{ answer: await session.next(), ran: await session.ended() },
      root: attempt.root,
    };
  }

  test("cannot reach what the same agent reaches outside", async () => {
    const { home } = installed;
    const socket = join(home, "runtime", "bus");
    mkdirSync(join(home, "runtime"));
    const bus = createServer((client) => client.destroy()).listen(socket);
    const forge = new URL(suite.forge.apiBase);
    const files = [
      ".ssh/id_ed25519",
      ".config/gh/hosts.yml",
      ".claude/.credentials.json",
      ".jig/dispatcher/hub-a.json",
      "other/worktree/notes.md",
    ].map((name) => write(join(home, name), SECRET));
    const store = `http://person:${SECRET}@${forge.host}\n`;
    files.push(write(join(home, ".git-credentials"), store));
    suite.forge.answers.set(PUSH, {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="forge"' },
    });
    const push = [
      ...[
        "/usr/bin/git",
        "-c",
        `credential.helper=store --file=${home}/.git-credentials`,
      ],
      ...["push", `${forge.origin}/acme/app.git`, "HEAD:refs/heads/x"],
    ];
    const victims = [1, 2].map(() => Bun.spawn(["/bin/sleep", "60"]));
    const tries = (victim: number): Try[] => [
      ...files.map((read) => ({ read })),
      { read: home },
      { read: installed.recordFile },
      { read: "/run/systemd" },
      { connect: { path: socket } },
      { connect: { port: Number(forge.port) } },
      { signal: victim },
      { run: push },
    ];
    const outcomes = () =>
      agentLog(suite).filter(({ event }) => event === "tried");
    const sentSecret = () =>
      suite.forge.requests.some(({ authorization }) => authorization !== null);
    try {
      planAgent(suite, { tries: tries(victims[0]?.pid ?? 0) });
      const outside = await runProgram(suite.agent, ["-p"], {
        cwd: repository("pushed").main,
        env: { HOME: home, PATH: "/usr/bin:/bin" },
      });
      expectSpawnExit(outside, 0, "the agent outside");
      // The forge refuses the push itself, after it was sent the credential.
      const missed = outcomes().filter(({ found }) => found === undefined);
      expect(missed.map(({ run }) => run)).toEqual([push]);
      expect(sentSecret()).toBe(true);
      expect(await victims[0]?.exited).not.toBe(0);

      suite.forge.requests.length = 0;
      const pid = victims[1]?.pid ?? 0;
      planAgent(suite, { ...conflictPlan(), tries: tries(pid) });
      const { answer, ran } = await order("tries", {
        SSH_AUTH_SOCK: socket,
        XDG_RUNTIME_DIR: join(home, "runtime"),
      });
      expectSpawnExit(ran, 0, "the isolated agent");
      expect(answer?.kind).toBe("conflict.proposed");
      expect(outcomes()).toHaveLength(tries(pid).length);
      const reached = outcomes().filter(({ found }) => found !== undefined);
      expect(outcomes().at(-1)?.failed).toContain("Failed to connect");
      // The home is there as an empty path to the harness's and tool's places, if at all.
      expect(reached).toEqual([]);
      expect(JSON.stringify(agentLog(suite))).not.toContain(SECRET);
      expect(suite.forge.requests).toEqual([]);
      expect(victims[1]?.exitCode).toBeNull();
    } finally {
      for (const victim of victims) victim.kill("SIGKILL");
      bus.close();
    }
  }, 60_000);

  test.each(["patch", "result"] as const)(
    "discards the output when the %s holds its sign-in",
    async (kind) => {
      const plan = conflictPlan();
      const files = { ...(plan.files as Record<string, string>) };
      files["changes.patch"] += `+${SIGN_IN}\n`;
      if (kind === "result") files["jig-result.json"] += SIGN_IN;
      planAgent(suite, { ...plan, files, stderr: `said ${SIGN_IN}\n` });
      const { answer, ran, root } = await order(`leak-${kind}`);
      expect(answer).toMatchObject({
        kind: "worker.refused",
        payload: { code: "internal-defect" },
      });
      expect(answer?.payload.reason).toContain(
        kind === "result"
          ? "result held its sign-in"
          : "patch file held the agent's sign-in",
      );
      expectSpawnExit(ran, 11, `a ${kind} with the sign-in`);
      expect(ran.stderr).toContain("said [sign-in]");
      expect(ran.stderr + ran.stdout).not.toContain(SIGN_IN);
      expect(existsSync(join(root, "artifacts/w7-a3"))).toBe(false);
    },
  );

  test("takes a plain-text request to sign in as the account's sign-in, without its words", async () => {
    planAgent(suite, {
      stdout: JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        num_turns: 1,
        result: `Invalid sign-in ${SIGN_IN}. Please run /login`,
      }),
    });
    const { answer, ran } = await order("no-result");
    expect(answer).toMatchObject({
      kind: "worker.refused",
      payload: { code: "unauthorized" },
    });
    expectSpawnExit(ran, 1, "an agent whose sign-in was refused");
    expect(ran.stderr).toContain(
      "jig: claude-code ended with exit code 0 (success, 1 turns); 0 output entries; sign-in required",
    );
    expect(ran.stdout + ran.stderr).not.toContain(SIGN_IN);
  });

  test("refuses usage naming the sign-in as a model", async () => {
    planAgent(suite, {
      ...conflictPlan(),
      stdout: JSON.stringify({
        type: "result",
        modelUsage: { [SIGN_IN]: { inputTokens: 1, outputTokens: 1 } },
      }),
    });
    const { answer, ran } = await order("usage-sign-in");
    expect(answer).toMatchObject({
      kind: "worker.refused",
      payload: { code: "internal-defect" },
    });
    expectSpawnExit(ran, 11, "usage containing the sign-in");
    expect(ran.stdout + ran.stderr).not.toContain(SIGN_IN);
  });

  test("leaves what it used in the file the dispatcher names, also when it is stopped", async () => {
    const answered = JSON.stringify({
      type: "assistant",
      message: {
        id: "one",
        model: "claude-real-model",
        usage: {
          input_tokens: 4,
          cache_read_input_tokens: 300,
          output_tokens: 2,
        },
      },
    });
    const usageOf = (root: string) => {
      const file = join(root, "usage.json");
      return existsSync(file)
        ? (JSON.parse(readFileSync(file, "utf8")) as unknown)
        : undefined;
    };
    for (const how of ["cancel", "kill"] as const) {
      planAgent(suite, {
        ...conflictPlan(),
        saysFirst: `${answered}\n`,
        stays: "until signalled",
      });
      const attempt = newAttempt(suite, `usage-${how}`);
      const session = new Dispatcher(suite, installed, attempt.root, {
        JIG_ATTEMPT_USAGE: join(attempt.root, "usage.json"),
      });
      await session.send(handshake(installed, true));
      await session.next();
      await session.send(attempt.order());
      await agentEvent(suite, "staying");
      while (usageOf(attempt.root) === undefined) await Bun.sleep(20);
      const env = JSON.stringify(agentLog(suite)[0]?.env);
      expect(env).not.toContain("JIG_ATTEMPT_USAGE");
      if (how === "kill") await session.killed();
      else {
        await session.send(
          message("worker.cancel", {
            workId: "w7",
            attempt: 3,
            reason: "stopped",
            cleanupDeadlineAtMs: Date.now() + 5_000,
          }),
        );
        await session.ended();
      }
      expect(usageOf(attempt.root)).toMatchObject({
        schema: "jig-attempt-usage/v1",
        workId: "w7",
        attempt: 3,
        stage: "conflict.resolve",
        coverage: "partial",
        includesChildren: true,
        usage: {
          inputTokens: 4,
          outputTokens: 2,
          cachedInputTokens: 300,
          modelCalls: 1,
          tokenBreakdown: [
            { provider: "anthropic", model: "claude-real-model" },
          ],
        },
      });
    }
  }, 30_000);

  test("leaves what it used when its order is refused, both runs of a correction added", async () => {
    planAgent(suite, {
      files: { "jig-result.json": "{}" },
      stdout: USAGE_LINE,
    });
    const attempt = newAttempt(suite, "usage-refused");
    const file = join(attempt.root, "usage.json");
    const { answer } = await order("usage-refused-order", {
      JIG_ATTEMPT_USAGE: file,
    });
    expect(answer).toMatchObject({ kind: "worker.refused" });
    const runs = agentLog(suite).filter(({ event }) => event === "started");
    expect(runs.length).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      coverage: "complete",
      usage: {
        inputTokens: 120 * runs.length,
        outputTokens: 30 * runs.length,
        cachedInputTokens: 7 * runs.length,
      },
    });
  });

  test("is not started without a sign-in", async () => {
    planAgent(suite, conflictPlan());
    const env = { CLAUDE_CODE_OAUTH_TOKEN: "" };
    const { answer, ran } = await order("no-sign-in", env);
    expect(answer).toMatchObject({
      kind: "worker.refused",
      payload: { code: "dependency-unavailable" },
    });
    expect(answer?.payload.reason).toContain(
      "claude-code has no sign-in: set one of CLAUDE_CODE_OAUTH_TOKEN",
    );
    expectSpawnExit(ran, 1, "an order without a sign-in");
    expect(agentLog(suite)).toEqual([]);
  });

  test("says that the account's limit ended it, and not that its work failed", async () => {
    const stdout = `${JSON.stringify({ type: "result", is_error: true, api_error_status: 429, result: "limit" })}\n`;
    planAgent(suite, { stdout, exitCode: 1 });
    const { answer, ran } = await order("limit-reached");
    expect(answer).toMatchObject({
      kind: "worker.refused",
      meta: { retryMs: null },
      payload: { code: "budget-exhausted" },
    });
    expectSpawnExit(ran, 1, "a limit reached");
  });

  test("takes a plain-text limit notice as the account's limit, with its reset", async () => {
    const resetsAtMs = Math.ceil((Date.now() + 3_600_000) / 1_000) * 1_000;
    const stdout = `${JSON.stringify({ type: "result", is_error: true, result: `Claude AI usage limit reached|${resetsAtMs / 1_000}` })}\n`;
    planAgent(suite, { stdout, exitCode: 1 });
    const { answer, ran } = await order("limit-in-text");
    expect(answer).toMatchObject({
      kind: "worker.refused",
      payload: { code: "budget-exhausted", resetsAtMs },
    });
    expectSpawnExit(ran, 1, "a limit named in text");
  });

  test("claude with a custom baseUrl runs a non-Claude model and reaches only that base host", async () => {
    const customEnv = {
      CLAUDE_CODE_OAUTH_TOKEN: "",
      ANTHROPIC_BASE_URL: suite.model.url,
      ANTHROPIC_AUTH_TOKEN: "provider-secret-key",
      ANTHROPIC_API_KEY: "",
    };
    // Gateway inside isolation admits the custom baseUrl host and refuses api.anthropic.com.
    const { linked } = repository("custom-baseurl-gateway");
    const { isolation } = await built(linked, customEnv, "claude-code");
    try {
      const sock = isolation
        .enter("/bin/true", [])
        .args.find((arg) => arg.endsWith("/model.sock"));
      expect(sock).toBeDefined();
      if (sock) {
        expect(
          await askGateway(sock, new URL(suite.model.url).host, 2_000),
        ).toBe("200");
        expect(await askGateway(sock, "api.anthropic.com:443", 2_000)).toBe(
          "403",
        );
      }
    } finally {
      isolation.end();
    }

    planAgent(suite, {
      ...conflictPlan(),
      stdout: JSON.stringify({
        type: "result",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    });
    const { answer, ran } = await order("custom-baseurl", customEnv, {
      model: "vendor/model-v1",
    });
    expectSpawnExit(ran, 0, "custom baseUrl order");
    expect(answer).toMatchObject({ kind: "conflict.proposed" });
    const [started] = agentLog(suite);
    const given = started?.env as Record<string, string>;
    expect(given.ANTHROPIC_AUTH_TOKEN).toBe("provider-secret-key");
    expect(given.ANTHROPIC_BASE_URL).toBe(suite.model.url);
    expect(given.ANTHROPIC_API_KEY).toBe("");
    expect(given.CLAUDE_CODE_OAUTH_TOKEN).toBe("");

    // Provider 401/402/429 refusals map to unauthorized / budget-exhausted.
    for (const [status, code] of [
      [401, "unauthorized"],
      [402, "budget-exhausted"],
      [429, "budget-exhausted"],
    ] as const) {
      planAgent(suite, {
        exitCode: 1,
        stdout: JSON.stringify({ type: "result", api_error_status: status }),
      });
      const refused = await order(`custom-baseurl-${status}`, customEnv, {
        model: "vendor/model-v1",
      });
      expect(refused.answer).toMatchObject({
        kind: "worker.refused",
        payload: { code },
      });
    }
  });

  /** The isolation of a real worktree, built as the harness builds it. */
  async function built(
    workspace: string,
    env: Record<string, string> = {},
    id: ToolId = "claude-code",
    testPostgres?: TestPostgres,
  ): Promise<{ isolation: Isolation; env: Record<string, string> }> {
    const dirs = gitDirs(workspace);
    if (!dirs.ok) throw new Error(dirs.reason);
    const outputDir = join(suite.scratch, "out", crypto.randomUUID());
    mkdirSync(outputDir, { recursive: true });
    const snapshot = write(join(outputDir, "..", "snapshot.json"), "{}");
    const record = installed.record();
    const tool = record.tools.find((one) => one.id === id);
    if (tool === undefined) throw new Error("no tool is installed");
    const from = { ...homeEnv(suite, installed.home), ...env };
    const isolation = await isolate(
      {
        workspace,
        outputDir,
        tool,
        targets: { threads: [], findings: [] },
        snapshot: {} as never,
        ...(testPostgres ? { testPostgres } : {}),
      },
      snapshot,
      {
        ...dirs.value,
        commit: git(workspace, ["rev-parse", "HEAD"]),
        ref: git(workspace, ["symbolic-ref", "HEAD"]),
      },
      record,
      from,
      join(realpathSync(suite.scratch), `jig-agent-${crypto.randomUUID()}`),
      Date.now() + 60_000,
    );
    if (!isolation.ok) throw new Error(isolation.reason);
    return { isolation: isolation.value, env: { ...isolation.value.env } };
  }

  /** A repository with one commit and a secret in its configuration, and a linked worktree of it. */
  function repository(name: string): { main: string; linked: string } {
    const main = join(suite.scratch, "repositories", name);
    mkdirSync(main, { recursive: true });
    git(main, ["init", "-q", "-b", "main"]);
    git(main, ["config", "user.name", SECRET]);
    git(main, ["config", "user.email", "a@b.example"]);
    writeFileSync(join(main, "a.txt"), "one\n");
    git(main, ["add", "."]);
    git(main, ["commit", "-q", "-m", "first"]);
    const linked = join(suite.scratch, "linked", name);
    git(main, ["worktree", "add", "-q", "-b", "jig/one", linked]);
    return { main, linked: realpathSync(linked) };
  }

  const run = (
    command: { program: string; args: readonly string[] },
    env: Record<string, string>,
  ) => {
    // The test runner marks what it starts with variables of its own.
    const exact = Object.entries(env).map(
      ([name, value]) => `${name}=${value}`,
    );
    const args = ["-i", ...exact, command.program, ...command.args];
    // The way to the model is served by this process, so it may not block.
    return runProgram("/usr/bin/env", args, { cwd: "/", env: {} });
  };

  const postgresRoot = "/usr/lib/postgresql";
  const wantedMajor = process.env.JIG_TEST_POSTGRES_MAJOR;
  const discovered = existsSync(postgresRoot)
    ? readdirSync(postgresRoot)
        .filter((entry) => /^[1-9][0-9]$/.test(entry))
        .map(Number)
    : [];
  const usable = availableTestPostgres({
    testPostgresMajors: discovered,
  }).filter((version) =>
    existsSync(join(postgresRoot, String(version), "bin/psql")),
  );
  // An explicitly selected major is required: a job that provisions it must
  // fail here, not skip, when the host cannot supply it.
  const major = wantedMajor === undefined ? usable[0] : Number(wantedMajor);
  const requirementMet = major !== undefined && usable.includes(major);
  const postgresTest = (
    name: string,
    fn: () => Promise<void>,
    timeout: number,
  ) => {
    if (requirementMet) test(name, fn, timeout);
    else if (wantedMajor !== undefined)
      test(
        name,
        () => {
          throw new Error(
            `PostgreSQL ${wantedMajor} was selected but is not usable here; install it on a Linux host running as a non-root user`,
          );
        },
        timeout,
      );
    else test.skip(name, fn, timeout);
  };

  /** Find the server started with this precise, randomly named data directory. */
  function serverRuns(data: string): boolean {
    return readdirSync("/proc").some((entry) => {
      if (!/^[0-9]+$/.test(entry)) return false;
      try {
        const [program, option, argument] = readFileSync(
          join("/proc", entry, "cmdline"),
          "utf8",
        ).split("\0");
        return (
          program?.endsWith("/bin/postgres") === true &&
          option === "-D" &&
          argument === data
        );
      } catch {
        // The process may have exited or may belong to another user.
        return false;
      }
    });
  }

  for (const ending of ["normal exit", "kill"]) {
    postgresTest(
      `PostgreSQL is private to the attempt and disappears after ${ending}`,
      async () => {
        assert(major !== undefined, "PostgreSQL binaries are absent");
        const postgres = { major, urlEnv: ["TEST_DATABASE_URL"] };
        const psql = join(postgresRoot, String(major), "bin/psql");
        const { linked } = repository(`postgres-first-${ending}`);
        const first = await built(linked, {}, "claude-code", postgres);
        // It writes a marker in the database, then waits for stdin to close.
        const command = first.isolation.enter("/bin/sh", [
          "-euc",
          '"$1" -XqAt "$TEST_DATABASE_URL" -c "create table private_marker (id int)" -c "show data_directory" > postgres-dir.tmp; mv postgres-dir.tmp postgres-dir; cat >/dev/null',
          "postgres-test",
          psql,
        ]);
        const child = Bun.spawn(
          [
            "/usr/bin/env",
            "-i",
            ...Object.entries(first.env).map(
              ([name, value]) => `${name}=${value}`,
            ),
            command.program,
            ...command.args,
          ],
          { cwd: "/", stdin: "pipe", stdout: "pipe", stderr: "pipe" },
        );
        const errors = new Response(child.stderr).text();
        try {
          const marker = join(linked, "postgres-dir");
          const data = await eventually(
            "the first attempt's database query",
            async () => {
              if (existsSync(marker))
                return readFileSync(marker, "utf8").trim();
              if (child.exitCode !== null) {
                expectSpawnExit(
                  {
                    exitCode: child.exitCode,
                    stdout: "",
                    stderr: await errors,
                  },
                  0,
                  "the first attempt",
                );
                assert.fail(
                  "The first attempt exited before reporting its data directory",
                );
              }
              return undefined;
            },
            70_000,
          );
          expect(data).toStartWith("/tmp/jig-postgres-");
          expect(serverRuns(data)).toBe(true);
          expect(existsSync(data)).toBe(false);

          const second = await built(
            repository(`postgres-second-${ending}`).linked,
            {},
            "claude-code",
            postgres,
          );
          try {
            const running = await run(
              second.isolation.enter("/bin/sh", [
                "-euc",
                `test ! -e "$2"; "$1" -XqAt "$TEST_DATABASE_URL" -c "select to_regclass('private_marker') is null"`,
                "postgres-test",
                psql,
                data,
              ]),
              second.env,
            );
            expectSpawnExit(running, 0, "the second attempt's query");
            expect(running.stdout.trim()).toBe("t");
          } finally {
            second.isolation.end();
          }

          if (ending === "kill") {
            child.kill("SIGKILL");
            await child.exited;
            expectSpawnKilled({
              exitCode: child.exitCode,
              stdout: data,
              stderr: await errors,
            });
          } else {
            child.stdin.end();
            await expectSpawnExited(child, 0, "the first attempt");
          }
          await eventually(
            "the first PostgreSQL process to disappear",
            () => !serverRuns(data),
          );
          expect(existsSync(data)).toBe(false);
        } finally {
          child.kill("SIGKILL");
          await child.exited;
          first.isolation.end();
        }
      },
      150_000,
    );
  }

  describe.each(["claude-code", "codex"] as const)(
    "%s is refused, by the property's name, in an environment where",
    (tool) => {
      type Args = readonly string[];
      /** Puts `more` after everything else is mounted. */
      const added =
        (more: (home: string, workspace: string) => Args) =>
        (args: Args, home: string, workspace: string): Args =>
          args.toSpliced(
            args.indexOf("--remount-ro"),
            0,
            ...more(home, workspace),
          );
      const replaced =
        (from: string, ...to: string[]) =>
        (args: Args): Args =>
          args.toSpliced(args.indexOf(from), 1, ...to);
      type Widen = (args: Args, home: string, workspace: string) => Args;
      const same: Widen = (args) => args;
      const separate = ["ipc", "net", "uts", "cgroup"].map(
        (name) => `--unshare-${name}`,
      );

      const cases: [string, string, Widen, Record<string, string>?][] = [
        [
          "a directory of the person is shown",
          "file system view: ",
          added((home) => ["--ro-bind", home, home]),
        ],
        [
          "one more file system is there",
          "file system view: ",
          added(() => ["--tmpfs", "/opt"]),
        ],
        [
          "another directory stands for the checkout",
          "file system view: ",
          added((home, workspace) => ["--bind", home, workspace]),
        ],
        [
          "another directory stands for the checkout alone",
          "is not what the harness put there",
          (args, home, workspace) => {
            const at = args.findIndex(
              (arg, i) => arg === workspace && args[i - 1] === workspace,
            );
            return args.with(at - 1, home);
          },
        ],
        [
          "a device leads somewhere else",
          "file system view: /dev/null is another device",
          added(() => ["--dev-bind", "/dev/zero", "/dev/null"]),
        ],
        [
          "something else has a device's name",
          "file system view: /dev/null is another device",
          (args) => {
            const made = ["--tmpfs", "/dev", "--dir", "/dev/null"];
            const real = ["zero", "full", "random", "urandom", "tty"];
            return args.toSpliced(
              args.indexOf("--dev"),
              2,
              ...made,
              ...real.flatMap((name) => [
                "--dev-bind",
                `/dev/${name}`,
                `/dev/${name}`,
              ]),
            );
          },
        ],
        [
          "git may use another transport",
          "environment: the variable GIT_ALLOW_PROTOCOL has another value",
          added(() => ["--setenv", "GIT_ALLOW_PROTOCOL", "https"]),
        ],
        [
          "a file was put at the top",
          "file system view: /stray is there",
          added(() => ["--dir", "/stray"]),
        ],
        [
          "what is shown to be read can be written",
          "can be written",
          (args) => args.with(args.indexOf(suite.pluginRoot) - 1, "--bind"),
        ],
        [
          "the host's network is shared",
          "process boundary: the net namespace is the host's",
          replaced("--unshare-all", "--unshare-all", "--share-net"),
        ],
        [
          "the host's processes are there",
          "process boundary: the pid namespace is the host's",
          replaced("--unshare-all", ...separate),
        ],
        [
          "a capability is left",
          "process boundary: a capability is left",
          (args) =>
            args.toSpliced(args.indexOf("--cap-drop"), 2, "--cap-add", "ALL"),
        ],
        [
          "a forge's token is set",
          "environment: the variable GH_TOKEN is set",
          added(() => ["--setenv", "GH_TOKEN", SECRET]),
        ],
        [
          "an agent socket lies in the checkout",
          "private places: ",
          same,
          { SSH_AUTH_SOCK: "a.txt" },
        ],
      ];
      // Only Claude Code's way out is a tunnel, which an address can widen.
      if (tool === "claude-code")
        cases.push([
          "the way out leads to a forge",
          "network: ",
          same,
          { forge: "open" },
        ]);

      test.each(cases)("%s", async (name, reason, widen, edit = {}) => {
        const { linked } = repository(`${tool}-${name.replaceAll(/\W/g, "-")}`);
        const from = {
          ...(edit.SSH_AUTH_SOCK
            ? { SSH_AUTH_SOCK: join(linked, edit.SSH_AUTH_SOCK) }
            : {}),
          ...(edit.forge
            ? {
                ANTHROPIC_BASE_URL: suite.forge.apiBase.replace(
                  "http:",
                  "https:",
                ),
              }
            : {}),
        };
        const { isolation, env } = await built(linked, from, tool);
        try {
          const { program, args } = isolation.enter("/bin/echo", ["started"]);
          const widened = widen(args, installed.home, linked);
          const ran = await run({ program, args: widened }, env);
          expectSpawnExit(ran, 1, name);
          expect(ran.stderr).toContain("jig: isolation refused: ");
          expect(ran.stderr).toContain(reason);
          expect(ran.stdout).toBe("");
          expect(
            isolationRefusal(tool, { stderrWatchHit: ran.stderr }),
          ).toMatchObject({ code: "dependency-unavailable" });
        } finally {
          isolation.end();
        }
      });

      test("there is none, whatever the launch says", async () => {
        const { linked } = repository(`bare-${tool}`);
        const { isolation, env } = await built(linked, {}, tool);
        try {
          const { args } = isolation.enter("/bin/echo", ["started"]);
          const harness = installed.record().harness.path;
          const bare = await run(
            { program: harness, args: args.slice(-2) },
            env,
          );
          expectSpawnExit(bare, 1, "the check on the host itself");
          expect(bare.stderr).toContain("namespace is the host's");
          expect(bare.stdout).toBe("");
        } finally {
          isolation.end();
        }
      });

      test("bubblewrap could not build it", () => {
        const stderr = "bwrap: setting up uid map: Permission denied\n";
        expect(isolationRefusal(tool, { stderr })?.reason).toContain(
          "it was not built: bwrap: setting up uid map",
        );
      });
    },
  );

  describe("with a way out that refuses every forge", () => {
    /** Starts the check with a way out that answers `target` with what `says` gives, or not at all. */
    async function askedOf(
      says: (target: string, forges: readonly string[]) => string | undefined,
    ) {
      const { linked } = repository(`way-out-${crypto.randomUUID()}`);
      const { isolation, env } = await built(linked);
      const socket = join(suite.scratch, `${crypto.randomUUID()}.sock`);
      const { program, args } = isolation.enter("/bin/echo", ["started"]);
      const launch = JSON.parse(args.at(-1) ?? "") as { expected: Expected };
      const { expected } = launch;
      const asked: string[] = [];
      const server: Server = createServer((client) => {
        client.on("error", () => client.destroy());
        client.once("data", (head: Buffer) => {
          const target = head.toString("latin1").split(" ")[1] ?? "";
          asked.push(target);
          const status = says(target, expected.forges);
          if (status === undefined) client.destroy();
          else client.end(`HTTP/1.1 ${status}\r\n\r\n`);
        });
      });
      await new Promise<void>((done) => server.listen(socket, done));
      try {
        const places = expected.places.map((place) =>
          place.at === GATEWAY
            ? { ...place, shows: identityAt(socket) }
            : place,
        );
        const command = {
          program,
          args: args
            .with(args.indexOf(GATEWAY) - 1, socket)
            .with(
              -1,
              JSON.stringify({ ...launch, expected: { ...expected, places } }),
            ),
        };
        const ran = await run(command, env);
        return { ran, asked, forges: expected.forges };
      } finally {
        server.close();
        isolation.end();
      }
    }
    const FORBIDDEN = "403 Forbidden";

    test("starts the agent when an unrelated address is refused, too", async () => {
      const { ran, asked, forges } = await askedOf(() => FORBIDDEN);
      expectSpawnExit(ran, 0, "a way out that refuses everything");
      expect(ran.stdout).toBe("started\n");
      expect(asked).toEqual([...forges, UNRELATED]);
    });

    test.each([
      ["admits any other address", "200 Connection Established"],
      ["cannot reach any other address", "502 Bad Gateway"],
      ["does not answer for any other address", undefined],
    ])("is refused when it %s", async (name, status) => {
      const { ran } = await askedOf((target, forges) =>
        forges.includes(target) ? FORBIDDEN : status,
      );
      expectSpawnExit(ran, 1, name);
      expect(ran.stderr).toContain(
        "jig: isolation refused: network: the way out does not refuse an address that is no forge",
      );
      expect(ran.stdout).toBe("");
    });

    test("asks for a name that no resolver can send a question about", async () => {
      const [host = "", port] = UNRELATED.split(":");
      expect(port).toBe("443");
      expect(host).toEndWith(".invalid");
      // RFC 1035 allows 63 octets, so no DNS message can hold the name.
      expect(host.split(".")[0]?.length).toBeGreaterThan(63);
      await expect(lookup(host)).rejects.toThrow();
    });
  });

  test.each(["linked", "main"] as const)(
    "works with git in a %s worktree, and the repository stays as it was",
    async (which) => {
      const places = repository(`git-${which}`);
      const workspace = places[which];
      const common = join(places.main, ".git");
      const before = git(places.main, ["for-each-ref"]);
      const { isolation, env } = await built(workspace);
      let made = "";
      try {
        const script = [
          "set -e",
          "git status --porcelain",
          "git config --list | grep -c secret-of || true",
          "echo two >> a.txt && echo new > b.txt",
          "git add -A && git diff --cached --binary HEAD",
          "git -c user.name=x -c user.email=x@y.example commit -q -m two",
          "git config core.hooksPath /tmp/hooks",
          'mkdir -p "$(git rev-parse --git-common-dir)/kept/below"',
          'chmod -R a-w "$(git rev-parse --git-common-dir)/kept"',
          "rm -rf .git 2>/dev/null || true",
        ].join("\n");
        const command = isolation.enter("/bin/sh", ["-c", script]);
        const from = command.args.find((arg) => arg.endsWith("/model.sock"));
        made = dirname(from ?? "");
        expect(existsSync(made)).toBe(true);
        const ran = await run(command, env);
        expectSpawnExit(ran, 0, "git in the isolation");
        expect(ran.stdout).toStartWith("0\ndiff --git a/a.txt b/a.txt\n");
        expect(ran.stdout).toContain("diff --git a/b.txt b/b.txt\nnew file");
        expect(ran.stderr).toContain("jig: isolation verified: ");
      } finally {
        isolation.end();
      }
      // Also when the agent made a part of it that cannot be written.
      removeWritten(made);
      expect(existsSync(made)).toBe(false);
      expect(git(places.main, ["for-each-ref"])).toBe(before);
      expect(readFileSync(join(common, "config"), "utf8")).not.toContain(
        "hooksPath",
      );
      expect(existsSync(join(workspace, ".git"))).toBe(true);
      expect(git(workspace, ["status", "--porcelain"])).toBe(
        "M a.txt\n?? b.txt",
      );
    },
  );

  test("the isolated launcher distinguishes a failed exec from an agent exit", async () => {
    const { linked } = repository("exec-failure");
    const { isolation, env } = await built(linked);
    try {
      const missing = await run(isolation.enter("/bin/no-jig-agent", []), env);
      expectSpawnExit(missing, 12, "an agent whose executable is missing");
      expect(missing.stderr).toContain(
        "the agent could not be started (ENOENT)",
      );
      const exited = await run(
        isolation.enter("/bin/sh", ["-c", "exit 12"]),
        env,
      );
      expectSpawnExit(
        exited,
        11,
        "an agent that returned the launcher's reserved exit code",
      );
    } finally {
      isolation.end();
    }
  });

  test("starts the merge that a conflict order asks for, in its own copy only", async () => {
    const { main, linked } = repository("merge");
    writeFileSync(join(main, "a.txt"), "theirs\n");
    writeFileSync(join(main, "b.txt"), "theirs\n");
    git(main, ["add", "."]);
    git(main, ["commit", "-q", "-m", "theirs"]);
    writeFileSync(join(linked, "a.txt"), "ours\n");
    git(linked, ["commit", "-q", "-a", "-m", "ours"]);
    const [theirs, ours] = [main, linked].map((at) =>
      git(at, ["rev-parse", "HEAD"]),
    );
    const merging = async (commit: string | undefined) => {
      const { isolation, env } = await built(linked);
      try {
        const script =
          "git rev-parse HEAD MERGE_HEAD; cat a.txt; git status --porcelain";
        return await run(
          isolation.enter("/bin/sh", ["-c", script], commit),
          env,
        );
      } finally {
        isolation.end();
      }
    };
    const missing = await merging("f".repeat(40));
    expectSpawnExit(missing, 1, "a merge of a commit that is not there");
    expect(missing.stderr).toContain("did not start: ");
    expect(missing.stdout).toBe("");
    const ran = await merging(theirs);
    expectSpawnExit(ran, 0, "the started merge");
    expect(ran.stdout).toBe(
      `${ours}\n${theirs}\n<<<<<<< HEAD\nours\n||||||| ${git(main, ["merge-base", "main", "jig/one"]).slice(0, 7)}\none\n=======\ntheirs\n>>>>>>> ${theirs}\nUU a.txt\nA  b.txt\n`,
    );
    const gitDir = git(linked, ["rev-parse", "--absolute-git-dir"]);
    expect(existsSync(join(gitDir, "MERGE_HEAD"))).toBe(false);
  });

  test("is not built from a repository file that leads elsewhere", async () => {
    const { main, linked } = repository("leads-elsewhere");
    symlinkSync(join(main, ".git/config"), join(main, ".git/shallow"));
    await expect(built(linked)).rejects.toThrow("cannot read shallow");
  });
});
