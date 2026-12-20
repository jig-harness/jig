// End-to-end and unit tests for running bounded read-only review workloads
// through Google's unmodified Antigravity CLI (`agy -p`) inside the standalone
// harness: explicit enablement, supported CLI version, Linux isolation, private
// per-user profile binding, distinct billing route with API-key stripping,
// least-privilege read-only `--settings`, OAuth redaction, and every failure
// mode (missing sign-in, permission refusal, quota/rate limit, timeout/cancel,
// failure after launch, malformed/incomplete output, and workspace mutation).
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  ANTIGRAVITY_BILLING_ROUTE_ENV,
  ANTIGRAVITY_ENABLE_ENV,
  ANTIGRAVITY_MIN_VERSION,
  ANTIGRAVITY_PROFILE_ENV,
  antigravityVersionProblem,
  classifyAntigravityFailure,
  redactOAuthText,
  validateProfileDir,
} from "../../../packages/harness/src/antigravity.ts";
import { agentEnv } from "../../../packages/harness/src/agent-env.ts";
import { toolFor } from "../../../packages/harness/src/tools.ts";
import type { AgyFixturePlan } from "./antigravity-program.ts";
import {
  Dispatcher,
  handshake,
  HEAD,
  isAlive,
  message,
  newAttempt,
} from "./session.ts";
import {
  type Home,
  homeEnv,
  installArgs,
  newHome,
  releaseWith,
  runProgram,
  startSuite,
  type Suite,
} from "./suite.ts";
import { buildName, lockedTool } from "./release.ts";

const AGY_FIXTURE = join(import.meta.dir, "antigravity-program.ts");
const THREAD = { threadId: "t1", threadRevision: 2 };
const SLOW = 60_000;

function writeAgyWrapper(dir: string): string {
  const program = join(dir, "agy");
  writeFileSync(
    program,
    `#!/bin/sh\nexec '${process.execPath}' --no-env-file --config=/dev/null '${AGY_FIXTURE}' '${dir}' "$@"\n`,
  );
  chmodSync(program, 0o755);
  return program;
}

function planAgy(dir: string, plan: AgyFixturePlan): void {
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
  rmSync(join(dir, "log.jsonl"), { force: true });
}

function readAgyLog(dir: string): Record<string, unknown>[] {
  const path = join(dir, "log.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function reviewFiles(withPatch = false): Record<string, string> {
  const artifacts = [
    {
      artifactId: "replies",
      kind: "review-reply",
      relativePath: "replies.json",
    },
    ...(withPatch
      ? [{ artifactId: "p", kind: "patch", relativePath: "p.patch" }]
      : []),
  ];
  return {
    "replies.json": JSON.stringify({
      replies: [{ ...THREAD, body: "Verified read-only finding." }],
    }),
    ...(withPatch ? { "p.patch": "diff --git a/a b/a\n" } : {}),
    "jig-result.json": JSON.stringify({
      schema: "jig-worker-result/v1",
      summary: "Bounded read-only review complete.",
      artifacts,
      threadOutcomes: [{ ...THREAD, disposition: "replied" }],
      summaryOutcomes: [],
    }),
  };
}

const SUCCESS_STDOUT = JSON.stringify({
  conversation_id: "c-agy-1",
  status: "SUCCESS",
  response: "Bounded read-only review complete.",
  duration_seconds: 1.4,
  num_turns: 1,
  usage: {
    input_tokens: 420,
    output_tokens: 85,
    thinking_tokens: 30,
    cache_read_tokens: 120,
    total_tokens: 505,
  },
});

describe("Antigravity standalone harness unit checks", () => {
  test("selects antigravity for native Gemini model slugs and checks version range", () => {
    expect(toolFor("gemini-4-neon-high")).toBe("antigravity");
    expect(toolFor("gemini-4-carbon-medium")).toBe("antigravity");
    expect(toolFor("gemini-pro-orchestrator-neon")).toBe("antigravity");
    expect(antigravityVersionProblem("1.6.0")).toBeUndefined();
    expect(antigravityVersionProblem(ANTIGRAVITY_MIN_VERSION)).toBeUndefined();
    expect(antigravityVersionProblem("1.5.19")).toContain("below");
    expect(antigravityVersionProblem("2.0.0")).toContain("1.x");
    expect(antigravityVersionProblem("garbage")).toContain("could not read");
  });

  test("isolates personal profile env and strips API keys, ADC, and forge secrets", () => {
    const env = agentEnv(
      {
        HOME: "/home/other",
        [ANTIGRAVITY_PROFILE_ENV]: "/var/lib/jig/profiles/alice",
        GEMINI_API_KEY: "AIza-secret",
        GOOGLE_API_KEY: "g-secret",
        GOOGLE_CLOUD_API_KEY: "gcp-secret",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/adc.json",
        AGY_ADC_AUTH: "true",
        GH_TOKEN: "ghp_secret",
        ANTHROPIC_API_KEY: "sk-ant",
      },
      "antigravity",
    );
    expect(env.HOME).toBe("/var/lib/jig/profiles/alice");
    expect(env.XDG_CONFIG_HOME).toBe("/var/lib/jig/profiles/alice/config");
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBeUndefined();
    expect(env.GOOGLE_CLOUD_API_KEY).toBeUndefined();
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(env.AGY_ADC_AUTH).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();

    // Missing JIG_ANTIGRAVITY_HOME strips ambient host HOME/XDG_* rather than inheriting them.
    const noProfileEnv = agentEnv(
      { HOME: "/home/host-user", XDG_CONFIG_HOME: "/home/host-user/.config" },
      "antigravity",
    );
    expect(noProfileEnv.HOME).toBeUndefined();
    expect(noProfileEnv.XDG_CONFIG_HOME).toBeUndefined();
  });

  test("redacts raw OAuth values including trailing-dash tokens and API keys without leaking secrets", () => {
    const raw =
      'status 401 Bearer ya29.a0AfH6SMBxSECRET123- refresh_token="1//0gSECRETREFRESH-" key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz-';
    const cleaned = redactOAuthText(raw);
    expect(cleaned).not.toContain("ya29.");
    expect(cleaned).not.toContain("1//0gSECRET");
    expect(cleaned).not.toContain("AIzaSy");
    const auth = classifyAntigravityFailure({
      code: 1,
      signal: null,
      stdout: JSON.stringify({
        conversation_id: "",
        status: "ERROR",
        response: "",
        error: `authentication required: ${raw}`,
      }),
      stderr: "",
    });
    expect(auth?.code).toBe("authority-unverified");
    expect(auth?.reason).not.toContain("ya29.");
    expect(auth?.reason).not.toContain("1//0gSECRET");
    // Assistant prose mentioning permission phrases inside JSON response does NOT trigger false refusal.
    expect(
      classifyAntigravityFailure({
        code: 0,
        signal: null,
        stdout: JSON.stringify({
          conversation_id: "c-prose",
          status: "SUCCESS",
          response:
            "This review notes permission denied and soft-denied edge cases.",
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        stderr: "",
      }),
    ).toBeUndefined();
    // Corrupted trailing JSON line fails closed rather than falling back to an earlier status object.
    expect(
      classifyAntigravityFailure({
        code: 0,
        signal: null,
        stdout: `${SUCCESS_STDOUT}\n{"event":"result","result":`,
        stderr: "",
      })?.code,
    ).toBe("internal-defect");
  });

  test("classifies NDJSON error events instead of accepting a following SUCCESS result", () => {
    const streamError = {
      code: 0,
      signal: null,
      stdout: [
        JSON.stringify({
          event: "error",
          error: {
            message:
              "tool action command(rm) requires approval and was soft-denied",
          },
        }),
        JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            structured_output: { verdict: "approve" },
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ].join("\n"),
      stderr: "",
    };
    expect(classifyAntigravityFailure(streamError)?.code).toBe(
      "effect-forbidden",
    );
    const errorOnly = {
      code: 1,
      signal: null,
      stdout: JSON.stringify({
        event: "error",
        error: "authentication required: not signed in",
      }),
      stderr: "",
    };
    expect(classifyAntigravityFailure(errorOnly)?.code).toBe(
      "authority-unverified",
    );
    const errorThenBareError = {
      code: 1,
      signal: null,
      stdout: [
        JSON.stringify({
          event: "error",
          error: "429 quota exhausted",
        }),
        JSON.stringify({
          event: "result",
          result: { status: "ERROR" },
        }),
      ].join("\n"),
      stderr: "",
    };
    expect(classifyAntigravityFailure(errorThenBareError)?.code).toBe(
      "dependency-unavailable",
    );
  });
});

describe.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "Antigravity Hub execution is Linux-isolated with POSIX profile modes",
  ),
)("Antigravity standalone harness end-to-end", () => {
  let suite: Suite;
  let agyDir: string;
  let agyProgram: string;
  let profileDir: string;
  let installed: Home;

  beforeAll(async () => {
    suite = await startSuite();
    agyDir = join(suite.scratch, "agy-fixture");
    mkdirSync(agyDir, { recursive: true, mode: 0o700 });
    agyProgram = writeAgyWrapper(agyDir);
    profileDir = join(suite.scratch, "alice-profile");
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    chmodSync(profileDir, 0o700);

    const releaseDir = releaseWith(suite, "with-antigravity", (manifest) => ({
      ...manifest,
      sequence: 2,
      tools: [
        lockedTool("codex", suite.pluginRoot),
        lockedTool("antigravity", suite.pluginRoot),
      ],
    }));
    installed = newHome(suite, "agy-home");
    const ran = await runProgram(
      join(releaseDir, buildName()),
      [
        ...installArgs(suite, releaseDir),
        "--tool",
        `antigravity=${suite.pluginRoot},${agyProgram}`,
      ],
      { cwd: suite.checkout, env: homeEnv(suite, installed.home) },
    );
    expectSpawnExit(ran, 0, "install harness with antigravity");
  }, SLOW);

  afterAll(() => suite?.stop());

  beforeEach(() => {
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      files: reviewFiles(false),
      stdout: SUCCESS_STDOUT,
      exitCode: 0,
    });
  });

  function agyExtra(
    extra: Record<string, string | undefined> = {},
  ): Record<string, string> {
    const base: Record<string, string> = {
      [ANTIGRAVITY_ENABLE_ENV]: "1",
      [ANTIGRAVITY_PROFILE_ENV]: profileDir,
      [ANTIGRAVITY_BILLING_ROUTE_ENV]: "personal-seat",
      GEMINI_API_KEY: "should-be-stripped",
      AGY_ADC_AUTH: "true",
    };
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete base[key];
      else base[key] = value;
    }
    return base;
  }

  function reviewOrder(
    attempt: ReturnType<typeof newAttempt>,
    execution: Record<string, unknown> = {},
  ) {
    return attempt.orderOf("review.respond", {
      prNumber: 7,
      headSha: HEAD,
      threads: [THREAD],
      execution: {
        workspaceRef: "worktrees/w7-a3",
        outputDir: "artifacts/w7-a3",
        procedure: "review",
        model: "gemini-4-neon-high",
        effort: "high",
        deadlineAtMs: Temporal.Now.instant().epochMilliseconds + 60_000,
        ...execution,
      },
    });
  }

  async function runReviewOnce(
    name: string,
    extra: Record<string, string | undefined> = {},
    order?: ReturnType<typeof reviewOrder>,
  ) {
    const attempt = newAttempt(suite, name);
    const snapshot = attempt.deliver("evidence.json");
    const dispatcher = new Dispatcher(
      suite,
      installed,
      attempt.root,
      agyExtra(extra),
    );
    await dispatcher.send(handshake(installed, true));
    const hello = await dispatcher.next();
    expect(hello?.kind).toBe("harness.handshake");
    await dispatcher.send(
      order ??
        attempt.orderOf("review.respond", {
          prNumber: 7,
          headSha: HEAD,
          threads: [THREAD],
          snapshot,
          execution: {
            workspaceRef: "worktrees/w7-a3",
            outputDir: "artifacts/w7-a3",
            procedure: "review",
            model: "gemini-4-neon-high",
            effort: "high",
            deadlineAtMs: Temporal.Now.instant().epochMilliseconds + 60_000,
          },
        }),
    );
    const first = await dispatcher.next();
    let reply = first;
    if (first?.kind === "worker.evidence.refresh") {
      await dispatcher.send({
        ...message("worker.evidence.updated", {
          workId: "w7",
          attempt: 3,
          snapshot,
        }),
        replyTo: first.id,
      });
      reply = await dispatcher.next();
    }
    await dispatcher.close();
    const ended = await dispatcher.ended();
    return { attempt, reply, ended };
  }

  test("runs bounded read-only review via agy -p with least-privilege settings and isolated profile", async () => {
    const { attempt, reply, ended } = await runReviewOnce("agy-ok");
    expect(reply?.kind).toBe("review.proposed");
    expect(reply?.payload).toMatchObject({
      workId: "w7",
      attempt: 3,
      threadOutcomes: [{ ...THREAD, disposition: "replied" }],
      usage: {
        inputTokens: 420,
        outputTokens: 85,
        tokenBreakdown: [
          expect.objectContaining({
            provider: "google-antigravity",
            model: "gemini-4-neon-high",
            stage: "review.respond",
            inputTokens: 420,
            outputTokens: 85,
            cacheReadTokens: 120,
          }),
        ],
      },
    });
    expect(reply).toBeDefined();
    if (reply === undefined) return;
    const usage = reply.payload.usage as {
      tokenBreakdown: Record<string, unknown>[];
    };
    const breakdown = usage.tokenBreakdown[0];
    // Unavailable cacheWriteTokens stays omitted/unknown rather than fabricated.
    expect(breakdown?.cacheWriteTokens).toBeUndefined();
    expectSpawnExit(ended, 0, "clean agy review");

    const entries = readAgyLog(agyDir);
    expect(entries.map((e) => e.event)).toEqual([
      "version",
      "login-status",
      "print",
    ]);
    const printEntry = entries[2] as {
      args: string[];
      settings: Record<string, unknown>;
      env: Record<string, string>;
    };
    expect(printEntry.args).toContain("-p");
    expect(printEntry.args).toContain("--no-server");
    expect(printEntry.args).toContain("--sandbox");
    expect(printEntry.args).toContain("--disable-slash-commands");
    expect(printEntry.args).toContain("--output-format");
    expect(printEntry.args).toContain("json");
    expect(printEntry.args).toContain("--print-timeout");
    expect(printEntry.args).not.toContain("--dangerously-skip-permissions");
    expect(printEntry.settings).toMatchObject({
      permissions: {
        allow: expect.arrayContaining([
          `read_file(${join(attempt.root, "artifacts", "w7-a3")})`,
        ]),
      },
    });
    expect(printEntry.env.HOME).toBe(profileDir);
    expect(printEntry.env.GEMINI_API_KEY).toBeUndefined();
    expect(printEntry.env.AGY_ADC_AUTH).toBeUndefined();
    expect(printEntry.settings).toMatchObject({
      agentMode: "default",
      toolPermission: "request-review",
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
      disableSlashCommands: true,
      modelProvider: "",
      permissions: {
        deny: expect.arrayContaining([
          "command(*)",
          "unsandboxed(*)",
          "mcp(*)",
          "read_url(*)",
          "execute_url(*)",
          "download_url(*)",
          `read_file(${profileDir})`,
          `write_file(${profileDir})`,
          `write_file(${suite.pluginRoot})`,
        ]),
      },
    });
    expect(existsSync(join(suite.decoys, "ran.log"))).toBe(false);
  });

  test("explains why workload waits when disabled or on an unsupported CLI version", async () => {
    const disabled = await runReviewOnce("agy-disabled", {
      [ANTIGRAVITY_ENABLE_ENV]: undefined,
    });
    expect(disabled.reply?.kind).toBe("worker.refused");
    expect(disabled.reply?.payload).toMatchObject({
      code: "dependency-unavailable",
      reason: expect.stringContaining("disabled"),
    });
    expect(readAgyLog(agyDir)).toEqual([]);

    planAgy(agyDir, { version: "1.5.19", signedIn: true });
    const oldVer = await runReviewOnce("agy-old-ver");
    expect(oldVer.reply?.kind).toBe("worker.refused");
    expect(oldVer.reply?.payload).toMatchObject({
      code: "version-incompatible",
      reason: expect.stringContaining("below"),
    });
    expect(readAgyLog(agyDir).map((e) => e.event)).toEqual(["version"]);
  });

  test("refuses non-personal billing routes, shared/symlink profiles, and write order kinds", async () => {
    const wrongRoute = await runReviewOnce("agy-api-route", {
      [ANTIGRAVITY_BILLING_ROUTE_ENV]: "api-key",
    });
    expect(wrongRoute.reply?.kind).toBe("worker.refused");
    expect(wrongRoute.reply?.payload).toMatchObject({
      code: "effect-forbidden",
      reason: expect.stringContaining("personal-seat"),
    });
    const unsetRoute = await runReviewOnce("agy-unset-route", {
      [ANTIGRAVITY_BILLING_ROUTE_ENV]: undefined,
    });
    expect(unsetRoute.reply?.kind).toBe("worker.refused");
    expect(unsetRoute.reply?.payload).toMatchObject({
      code: "effect-forbidden",
      reason: expect.stringContaining("personal-seat"),
    });

    const sharedProfile = join(suite.scratch, "shared-profile");
    mkdirSync(sharedProfile, { recursive: true, mode: 0o755 });
    chmodSync(sharedProfile, 0o755);
    expect(
      validateProfileDir(sharedProfile, "/tmp/w", "/tmp/o", "/tmp/s")?.code,
    ).toBe("effect-forbidden");
    const linkProfile = join(suite.scratch, "link-profile");
    symlinkSync(profileDir, linkProfile);
    expect(
      validateProfileDir(linkProfile, "/tmp/w", "/tmp/o", "/tmp/s")?.code,
    ).toBe("effect-forbidden");
    // Trailing-slash symlink, symlinked ancestor, whitespace padding, and in-checkout profiles are all refused.
    expect(
      validateProfileDir(`${linkProfile}/`, "/tmp/w", "/tmp/o", "/tmp/s")?.code,
    ).toBe("effect-forbidden");
    const symAncestor = join(suite.scratch, "sym-ancestor");
    symlinkSync(suite.scratch, symAncestor);
    expect(
      validateProfileDir(
        join(symAncestor, "alice-profile"),
        "/tmp/w",
        "/tmp/o",
        "/tmp/s",
      )?.code,
    ).toBe("effect-forbidden");
    expect(
      validateProfileDir(` ${profileDir} `, "/tmp/w", "/tmp/o", "/tmp/s")?.code,
    ).toBe("effect-forbidden");
    expect(
      validateProfileDir(suite.checkout, "/tmp/w", "/tmp/o", "/tmp/s")?.code,
    ).toBe("effect-forbidden");

    const writeAttempt = newAttempt(suite, "agy-write-order");
    const writeRun = await runReviewOnce(
      "agy-write-order-run",
      {},
      writeAttempt.order({}, { model: "gemini-4-neon-high", effort: "high" }),
    );
    expect(writeRun.reply?.kind).toBe("worker.refused");
    expect(writeRun.reply?.payload).toMatchObject({
      code: "outside-scope",
      reason: expect.stringContaining("read-only"),
    });
  });

  test("handles missing sign-in, permission refusal, quota limit, crash, malformed output, and read-only violations", async () => {
    // 1. Missing or expired sign-in
    planAgy(agyDir, { version: "1.6.0", signedIn: false });
    expect((await runReviewOnce("agy-no-auth")).reply?.payload).toMatchObject({
      code: "authority-unverified",
      reason: expect.stringContaining("sign-in"),
    });

    // 2. Permission refusal after column 320 on stderr (headless soft-deny even on exit 0)
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      files: reviewFiles(false),
      stdout: SUCCESS_STDOUT,
      stderr: `${"p".repeat(380)} notice: tool action command(git push) requires approval and was soft-denied\n`,
      exitCode: 0,
    });
    expect((await runReviewOnce("agy-perm")).reply?.payload).toMatchObject({
      code: "effect-forbidden",
      reason: expect.stringContaining("permission"),
    });

    // 3. Quota exhaustion / rate limiting
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      stdout: JSON.stringify({
        conversation_id: "c-rl",
        status: "ERROR",
        response: "",
        error:
          "429 RESOURCE_EXHAUSTED: quota exhausted until 2026-12-20T00:00:00Z",
      }),
      exitCode: 1,
    });
    expect((await runReviewOnce("agy-quota")).reply?.payload).toMatchObject({
      code: "dependency-unavailable",
      reason: expect.stringContaining("quota"),
    });

    // 4. Failure after launch with OAuth redaction across >64 KiB non-newline stderr & URL / boundaries
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      stdout: JSON.stringify({
        conversation_id: "c-crash",
        status: "ERROR",
        response: "",
        error: "upstream failure https://example.com/ya29.a0LEAKEDTOKEN123456-",
      }),
      stderr: `${"a".repeat(65_021)} ya29.a0STDERRLEAK987654- ${"b".repeat(500)} refresh_token=1//0gSTDERRREFRESH- key AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz.`,
      exitCode: 1,
    });
    const crashRun = await runReviewOnce("agy-crash");
    expect(crashRun.reply?.payload.code).toBe("internal-defect");
    expect(String(crashRun.reply?.payload.reason)).not.toContain(
      "ya29.a0LEAKED",
    );
    expect(crashRun.ended.stderr).not.toContain("ya29.a0STDERRLEAK");
    expect(crashRun.ended.stderr).not.toContain("1//0gSTDERRREFRESH");
    expect(crashRun.ended.stderr).not.toContain("AIzaSyAbCdEf");
    expect(crashRun.ended.stderr).toContain("[redacted-oauth]");

    // 5. Malformed/incomplete JSON output
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      files: reviewFiles(false),
      stdout: '{"status":"SUCCESS","usage":',
      exitCode: 0,
    });
    expect((await runReviewOnce("agy-malformed")).reply?.payload).toMatchObject(
      {
        code: "internal-defect",
        reason: expect.stringContaining("output"),
      },
    );

    // 6. Disallowed patch artifact on read-only route
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      files: reviewFiles(true),
      stdout: SUCCESS_STDOUT,
      exitCode: 0,
    });
    expect((await runReviewOnce("agy-patch")).reply?.payload).toMatchObject({
      code: "effect-forbidden",
      reason: expect.stringContaining("patch"),
    });

    // 7. Workspace mutation detected after launch
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      files: reviewFiles(false),
      touchWorkspaceFile: "unauthorized.txt",
      stdout: SUCCESS_STDOUT,
      exitCode: 0,
    });
    expect((await runReviewOnce("agy-mutate")).reply?.payload).toMatchObject({
      code: "effect-forbidden",
      reason: expect.stringContaining("workspace"),
    });

    // 7b. Git metadata mutation in the shared repository or the worktree's .git file
    for (const mode of ["config", "gitfile", "object"] as const) {
      planAgy(agyDir, {
        version: "1.6.0",
        signedIn: true,
        files: reviewFiles(false),
        touchGitMetadata: mode,
        stdout: SUCCESS_STDOUT,
        exitCode: 0,
      });
      expect(
        (await runReviewOnce(`agy-git-metadata-${mode}`)).reply?.payload,
      ).toMatchObject({
        code: "effect-forbidden",
        reason: expect.stringContaining("git metadata"),
      });
    }

    // 8. Disallowed "fixed" disposition on read-only route
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      files: {
        ...reviewFiles(false),
        "jig-result.json": JSON.stringify({
          schema: "jig-worker-result/v1",
          summary: "Claimed fixed on read-only route.",
          artifacts: [
            {
              artifactId: "replies",
              kind: "review-reply",
              relativePath: "replies.json",
            },
          ],
          threadOutcomes: [{ ...THREAD, disposition: "fixed" }],
          summaryOutcomes: [],
        }),
      },
      stdout: SUCCESS_STDOUT,
      exitCode: 0,
    });
    expect(
      (await runReviewOnce("agy-fixed-claim")).reply?.payload,
    ).toMatchObject({
      code: "effect-forbidden",
      reason: expect.stringContaining("fixed"),
    });
  });

  /** The agent and its own child are both gone after an attempt ended. */
  async function expectAgentGone(what: string): Promise<void> {
    const staying = readAgyLog(agyDir).find(
      (entry) => entry.event === "staying" && entry.child !== undefined,
    );
    expect(staying, `${what}: the agent stayed with a child`).toBeDefined();
    const pids = [staying?.pid, staying?.child];
    const until = Temporal.Now.instant().epochMilliseconds + 5_000;
    while (
      Temporal.Now.instant().epochMilliseconds < until &&
      pids.some((pid) => isAlive(pid))
    )
      await Bun.sleep(20);
    expect(pids.map((pid) => isAlive(pid))).toEqual([false, false]);
  }

  test("honors cancellation and deadline cleanup cleanly", async () => {
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      stays: "until signalled",
    });
    const cancelAttempt = newAttempt(suite, "agy-cancel");
    const dCancel = new Dispatcher(
      suite,
      installed,
      cancelAttempt.root,
      agyExtra(),
    );
    await dCancel.send(handshake(installed, true));
    await dCancel.next();
    await dCancel.send(reviewOrder(cancelAttempt));
    const deadline = Temporal.Now.instant().epochMilliseconds + 5_000;
    while (
      Temporal.Now.instant().epochMilliseconds < deadline &&
      !readAgyLog(agyDir).some((entry) => entry.event === "staying")
    ) {
      await Bun.sleep(20);
    }
    expect(readAgyLog(agyDir).some((entry) => entry.event === "staying")).toBe(
      true,
    );
    await dCancel.send(
      message("worker.cancel", {
        workId: "w7",
        attempt: 3,
        reason: "work-stopped",
        cleanupDeadlineAtMs: Temporal.Now.instant().epochMilliseconds + 5_000,
      }),
    );
    await dCancel.close();
    const ended = await dCancel.ended();
    expectSpawnExit(ended, 10, "cancelled agy attempt");
    await expectAgentGone("cancelled");

    // Deadline expiry while running refuses with deadline-passed and cleans up,
    // although the agent ignores the polite signal.
    planAgy(agyDir, {
      version: "1.6.0",
      signedIn: true,
      stays: "until killed",
    });
    const timeoutAttempt = newAttempt(suite, "agy-timeout");
    const dTimeout = new Dispatcher(
      suite,
      installed,
      timeoutAttempt.root,
      agyExtra(),
    );
    await dTimeout.send(handshake(installed, true));
    await dTimeout.next();
    await dTimeout.send(
      reviewOrder(timeoutAttempt, {
        deadlineAtMs: Temporal.Now.instant().epochMilliseconds + 700,
      }),
    );
    const timeoutReply = await dTimeout.next();
    expect(timeoutReply?.kind).toBe("worker.refused");
    expect(timeoutReply?.payload).toMatchObject({
      code: "deadline-passed",
    });
    await dTimeout.close();
    await dTimeout.ended();
    await expectAgentGone("deadline");

    // Cancellation during preflight probe aborts promptly instead of blocking 5s.
    planAgy(agyDir, {
      version: "1.6.0",
      versionStays: true,
      signedIn: true,
    });
    const probeCancelAttempt = newAttempt(suite, "agy-probe-cancel");
    const dProbeCancel = new Dispatcher(
      suite,
      installed,
      probeCancelAttempt.root,
      agyExtra(),
    );
    await dProbeCancel.send(handshake(installed, true));
    await dProbeCancel.next();
    await dProbeCancel.send(reviewOrder(probeCancelAttempt));
    const probeWaitDeadline = Temporal.Now.instant().epochMilliseconds + 3_000;
    while (
      Temporal.Now.instant().epochMilliseconds < probeWaitDeadline &&
      !readAgyLog(agyDir).some((entry) => entry.event === "version")
    ) {
      await Bun.sleep(20);
    }
    const cancelStarted = Temporal.Now.instant().epochMilliseconds;
    await dProbeCancel.send(
      message("worker.cancel", {
        workId: "w7",
        attempt: 3,
        reason: "work-stopped",
        cleanupDeadlineAtMs: cancelStarted + 3_000,
      }),
    );
    await dProbeCancel.close();
    const probeEnded = await dProbeCancel.ended();
    expectSpawnExit(probeEnded, 10, "cancelled agy preflight probe");
    expect(
      Temporal.Now.instant().epochMilliseconds - cancelStarted,
    ).toBeLessThan(3_000);
  }, 30_000);

  test("demonstrates the normal @jig/dispatcher host entry point with a controlled fixture", async () => {
    const fixtureFile = join(suite.scratch, "dispatcher-agy-fixture.json");
    const nowMs = 1_797_700_000_000;
    writeFileSync(
      fixtureFile,
      JSON.stringify({
        request: {
          workId: "w-3811-cli",
          attempt: 1,
          idempotencyKey: "idem-cli-1",
          repo: "acme/app",
          stage: "review.respond",
          model: "gemini-4-neon-high",
          effort: "high",
          requestedBillingRoute: "personal-seat",
          namedUser: "alice",
          expectedGrantRevision: 4,
          workspaceDir: "/srv/jig/work/cli/repo",
          outputDir: "/srv/jig/work/cli/out",
          snapshotPath: "/srv/jig/work/cli/snapshot.json",
          pluginRoot: "/opt/jig/plugin",
          deadlineAtMs: nowMs + 60_000,
          nowMs,
          requireSelectedRoute: false,
        },
        policy: {
          enabled: true,
          previousPolicyName: "default-codex-review",
          approvedScopes: [
            {
              repo: "acme/app",
              stage: "review.respond",
              allowedModels: ["gemini-4-neon-high"],
            },
          ],
          eligibleHosts: ["host-linux-1"],
          seats: [
            {
              namedUser: "alice",
              opaqueSeatHandle: "seat-sha256:aaaaaaaaaaaaaaaa",
              profileDir: "/var/lib/jig/profiles/alice",
              billingRoute: "personal-seat",
              consentRecordedAtMs: nowMs - 86_400_000,
              grantRevision: 4,
              grantExpiresAtMs: nowMs + 3_600_000,
            },
          ],
        },
        host: {
          hostId: "host-linux-1",
          platform: "linux",
          isolated: true,
          cliVersion: "1.6.0",
          nativeSignInActive: true,
          executionUid: 1000,
          profileOwnerUid: 1000,
          profileMode: 0o700,
          quotaWallState: "ok",
          quotaResetsAtMs: null,
          quotaResetSource: null,
        },
        execution: {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            conversation_id: "conv-cli-1",
            status: "SUCCESS",
            response: '{"verdict":"approve"}',
            structured_output: { verdict: "approve" },
            usage: { input_tokens: 300, output_tokens: 60 },
          }),
          stderr: "",
        },
      }),
    );
    const ran = await runProgram(
      process.execPath,
      [
        "--no-env-file",
        "--config=/dev/null",
        join(
          import.meta.dir,
          "..",
          "..",
          "..",
          "packages",
          "dispatcher",
          "src",
          "main.ts",
        ),
        "--antigravity-fixture",
        fixtureFile,
      ],
      { cwd: suite.scratch, env: homeEnv(suite, installed.home) },
    );
    expectSpawnExit(ran, 0, "dispatcher --antigravity-fixture");
    const parsed = JSON.parse(ran.stdout) as {
      package: string;
      antigravity: {
        grantRecheck: { ok: boolean };
        receipt: { outcome: string; effectiveBillingRoute: string };
        diagnostics: { routeStatus: string };
      };
    };
    expect(parsed.package).toBe("@jig/dispatcher");
    expect(parsed.antigravity.grantRecheck.ok).toBe(true);
    expect(parsed.antigravity.receipt.outcome).toBe("success");
    expect(parsed.antigravity.receipt.effectiveBillingRoute).toBe(
      "personal-seat",
    );
    expect(parsed.antigravity.diagnostics.routeStatus).toBe("admitted");

    // Missing path or malformed fixture exits 2 cleanly with structured JSON error.
    const dispatcherMain = join(
      import.meta.dir,
      "..",
      "..",
      "..",
      "packages",
      "dispatcher",
      "src",
      "main.ts",
    );
    const missingArg = await runProgram(
      process.execPath,
      [
        "--no-env-file",
        "--config=/dev/null",
        dispatcherMain,
        "--antigravity-fixture",
      ],
      { cwd: suite.scratch, env: homeEnv(suite, installed.home) },
    );
    expectSpawnExit(
      missingArg,
      2,
      "dispatcher --antigravity-fixture missing arg",
    );
    expect(JSON.parse(missingArg.stdout)).toMatchObject({
      package: "@jig/dispatcher",
      error: expect.stringContaining("antigravity-fixture"),
    });
    const badFixtureFile = join(suite.scratch, "bad-fixture.json");
    writeFileSync(
      badFixtureFile,
      JSON.stringify({ request: {}, policy: {}, host: {}, execution: {} }),
    );
    const badFixture = await runProgram(
      process.execPath,
      [
        "--no-env-file",
        "--config=/dev/null",
        dispatcherMain,
        "--antigravity-fixture",
        badFixtureFile,
      ],
      { cwd: suite.scratch, env: homeEnv(suite, installed.home) },
    );
    expectSpawnExit(
      badFixture,
      2,
      "dispatcher --antigravity-fixture malformed",
    );
    expect(JSON.parse(badFixture.stdout)).toMatchObject({
      package: "@jig/dispatcher",
      error: expect.stringContaining("invalid"),
    });
  });
});
