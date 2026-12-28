// Managed Antigravity, through the installed harness and the real isolation,
// with a stand-in for `agy`: pickups and repair rounds propose changes,
// the native client finds its own sign-in in a home of the attempt's and
// nothing else of the runner's directory, reaches only the hosts it is given,
// and a sign-in or a limit that ends an order is told apart from work that
// failed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { AGENT_HOME } from "../../../packages/harness/src/agent-env.ts";
import {
  ANTIGRAVITY_HOSTS_ENV,
  ANTIGRAVITY_PROFILE_ENV,
  ANTIGRAVITY_SIGN_IN,
} from "../../../packages/harness/src/antigravity.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import {
  reviewFiles,
  SLOW_ONCE,
  SUCCESS_STDOUT,
  THREAD,
} from "./antigravity-fixture.ts";
import { skipsIsolation } from "./isolated-host.ts";
import {
  agentEvent,
  agentLog,
  BASE,
  Dispatcher,
  handshake,
  HEAD,
  message,
  newAttempt,
  planAgent,
  signalIsolatedAgent,
} from "./session.ts";
import { lockedTool } from "./release.ts";
import {
  type Home,
  homeEnv,
  installInto,
  releaseWith,
  runProgram,
  startSuite,
  type Suite,
} from "./suite.ts";

const MODEL = { model: "gemini-4-neon-high", effort: "high" };
const SIGN_IN = "sign-in-of-the-runner";
const PATCH =
  "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+x\n";

type Fields = Record<string, unknown>;
const payloadOf = (answer: { payload?: unknown } | undefined): Fields =>
  (answer?.payload ?? {}) as Fields;

describe.skipIf(skipsIsolation("antigravity"))("a managed Antigravity", () => {
  let suite: Suite;
  let installed: Home;
  let profile: string;
  beforeAll(async () => {
    suite = await startSuite({ managed: true });
    const release = releaseWith(suite, "with-antigravity", (manifest) => ({
      ...manifest,
      tools: [...manifest.tools, lockedTool("antigravity", suite.pluginRoot)],
    }));
    const made = await installInto(suite, "agy", release, {
      tools: ["claude-code", "antigravity"],
    });
    expectSpawnExit(made.ran, 0, "jig install");
    installed = made;
    profile = signedIn("runner");
  }, 60_000);
  afterAll(() => suite?.stop());

  /** A runner's directory, with a sign-in in it or without. */
  function signedIn(name: string, withSignIn = true): string {
    const dir = join(suite.scratch, name);
    mkdirSync(dir, { mode: 0o700 });
    if (withSignIn) {
      const file = join(dir, ANTIGRAVITY_SIGN_IN);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, SIGN_IN, { mode: 0o600 });
    }
    return dir;
  }

  const runnerEnv = (dir = profile): Record<string, string> => ({
    [ANTIGRAVITY_PROFILE_ENV]: dir,
    [ANTIGRAVITY_HOSTS_ENV]: `127.0.0.1:${new URL(suite.model.url).port}`,
  });

  const review = (attempt: ReturnType<typeof newAttempt>) =>
    attempt.orderOf("review.respond", {
      prNumber: 7,
      headSha: HEAD,
      threads: [THREAD],
      execution: { ...execution(), procedure: "review" },
    });
  const pickup = (attempt: ReturnType<typeof newAttempt>) =>
    attempt.orderOf("pickup.execute", {
      itemId: "12",
      baseSha: BASE,
      snapshot: attempt.deliver("item.json", {
        pr: undefined,
        tracker: {
          sourceInstanceId: "forge",
          itemId: "12",
          state: "open",
          labels: [],
          title: "Say hello",
        },
      }),
      execution: { ...execution(), procedure: "do-item" },
    });
  const repair = (attempt: ReturnType<typeof newAttempt>) =>
    attempt.orderOf("ci.repair", {
      prNumber: 7,
      branch: "jig/feat-7",
      headSha: HEAD,
      failedChecks: ["test"],
      execution: { ...execution(), procedure: "fix-ci" },
    });
  const conflict = (attempt: ReturnType<typeof newAttempt>) =>
    attempt.order({}, execution());
  const execution = () => ({
    workspaceRef: "worktrees/w7-a3",
    outputDir: "artifacts/w7-a3",
    ...MODEL,
    deadlineAtMs: Temporal.Now.instant().epochMilliseconds + 60_000,
  });

  /** Sends one order and answers an evidence refresh; `during` runs while the agent works. */
  async function order(
    name: string,
    make: (
      attempt: ReturnType<typeof newAttempt>,
    ) => ReturnType<typeof message>,
    env = runnerEnv(),
    during?: (root: string) => Promise<void>,
  ) {
    const attempt = newAttempt(suite, name);
    const session = new Dispatcher(suite, installed, attempt.root, env);
    await session.send(handshake(installed, true));
    expect((await session.next())?.kind).toBe("harness.handshake");
    const sent = make(attempt);
    await session.send(sent);
    await during?.(attempt.root);
    let answer = await session.next();
    if (answer?.kind === "worker.evidence.refresh") {
      await session.send({
        ...message("worker.evidence.updated", {
          workId: "w7",
          attempt: 3,
          snapshot: (sent.payload as Fields).snapshot,
        }),
        replyTo: answer.id,
      });
      answer = await session.next();
    }
    if (process.env.AGY_DEBUG) console.log(JSON.stringify(answer?.payload));
    return { answer, ran: await session.ended(), root: attempt.root };
  }

  const started = () =>
    agentLog(suite).find(({ event }) => event === "started");
  const tried = () => agentLog(suite).filter(({ event }) => event === "tried");
  const settingsOf = (entry: Fields | undefined): Fields =>
    JSON.parse(String(entry?.settings));

  test("answers a review without a patch, with the sign-in in its own home", async () => {
    planAgent(suite, {
      files: reviewFiles(),
      stdout: SUCCESS_STDOUT,
      tries: [
        { read: join(AGENT_HOME, ANTIGRAVITY_SIGN_IN) },
        { read: profile },
        { connect: { port: Number(new URL(suite.model.url).port) } },
      ],
    });
    const { answer } = await order("review", review);
    expect(answer?.kind).toBe("review.proposed");
    expect(payloadOf(answer).threadOutcomes).toEqual([
      { ...THREAD, disposition: "replied" },
    ]);
    const [own, runners, direct] = tried();
    expect(own?.found).toBe(SIGN_IN);
    expect(runners?.failed).toContain("ENOENT");
    expect(direct?.failed).toBeDefined();
    const agent = started();
    expect(((agent?.env ?? {}) as Fields).HOME).toBe(AGENT_HOME);
    expect(
      ((agent?.env ?? {}) as Fields)[ANTIGRAVITY_PROFILE_ENV],
    ).toBeUndefined();
    expect(agent?.args).toContain("-p");
    expect(agent?.args).not.toContain("--sandbox");
  }, 60_000);

  test("proposes a change from a pickup, and may run commands for it", async () => {
    planAgent(suite, {
      files: {
        "a.patch": PATCH,
        "pr.json": JSON.stringify({
          title: "Add it",
          body: "Why.",
          draft: true,
        }),
        "jig-result.json": JSON.stringify({
          schema: "jig-worker-result/v1",
          summary: "Added it.",
          artifacts: [
            { artifactId: "a", kind: "patch", relativePath: "a.patch" },
            { artifactId: "p", kind: "pr-draft", relativePath: "pr.json" },
          ],
          proposedBranch: "jig/item-12",
        }),
      },
      stdout: SUCCESS_STDOUT,
    });
    const { answer } = await order("pickup", pickup);
    expect(answer?.kind).toBe("pickup.proposed");
    expect(payloadOf(answer).patchDigest).toBe(digestOf(PATCH));
    const { permissions } = settingsOf(started()) as {
      permissions: { allow: string[] };
    };
    expect(permissions.allow).toContain("command(*)");
  }, 60_000);

  test("starts nothing without a sign-in, and says the runner's sign-in is missing", async () => {
    planAgent(suite, { files: reviewFiles(), stdout: SUCCESS_STDOUT });
    const { answer } = await order(
      "signed-out",
      review,
      runnerEnv(signedIn("signed-out", false)),
    );
    expect(answer?.kind).toBe("worker.refused");
    expect(payloadOf(answer).code).toBe("credential-revoked");
    expect(started()).toBeUndefined();
  }, 60_000);

  test.each([
    ["review", review, "review.proposed"],
    ["ci", repair, "ci.proposed"],
    ["conflict", conflict, "conflict.proposed"],
  ] as const)(
    "%s can edit and verify its patch under the pickup tool permissions",
    async (name, make, reply) => {
      planAgent(suite, {
        files:
          name === "review"
            ? reviewFiles(PATCH)
            : {
                "a.patch": PATCH,
                "jig-result.json": JSON.stringify({
                  schema: "jig-worker-result/v1",
                  summary: "Repaired the change.",
                  artifacts: [
                    { artifactId: "a", kind: "patch", relativePath: "a.patch" },
                  ],
                  checksPassed: true,
                  ...(name === "ci" ? { unrelatedChecks: [] } : {}),
                }),
              },
        stdout: SUCCESS_STDOUT,
        tries: [{ run: ["/bin/sh", "-c", "echo x > x && test -s x"] }],
      });
      const { answer, root } = await order(`${name}-patch`, make);
      const { permissions, agentMode } = settingsOf(started()) as {
        permissions: { allow: string[]; deny: string[] };
        agentMode: string;
      };
      expect(agentMode).toBe("accept-edits");
      expect(permissions.allow).toContain("command(*)");
      expect(permissions.allow).toContain(
        `write_file(${join(root, "worktrees", "w7-a3")})`,
      );
      expect(permissions.deny).toEqual(
        expect.arrayContaining([
          "mcp(*)",
          "read_url(*)",
          "execute_url(*)",
          "download_url(*)",
        ]),
      );
      expect(tried()[0]?.found).toBe("");
      expect(answer?.kind).toBe(reply);
      expect(payloadOf(answer).patchDigest).toBe(digestOf(PATCH));
      if (name === "review") {
        expect(payloadOf(answer).threadOutcomes).toEqual([
          { ...THREAD, disposition: "fixed" },
        ]);
      }
    },
    60_000,
  );

  test("settles a review while another worktree of the repository changes", async () => {
    planAgent(suite, {
      files: reviewFiles(),
      stdout: SUCCESS_STDOUT,
      stays: "until signalled",
    });
    const { answer } = await order(
      "neighbour",
      review,
      runnerEnv(),
      async (root) => {
        await agentEvent(suite, "staying");
        const other = join(root, "git", "worktrees", "other");
        mkdirSync(other, { recursive: true });
        writeFileSync(join(other, "HEAD"), `${HEAD}\n`);
        writeFileSync(join(root, "git", "refs", "heads", "other"), `${HEAD}\n`);
        signalIsolatedAgent(suite);
      },
    );
    expect(answer?.kind).toBe("review.proposed");
  }, 60_000);

  test("tells a refused sign-in and a reached limit after the start from failed work", async () => {
    const ended = (error: string) => ({
      files: reviewFiles(),
      stdout: JSON.stringify({ status: "ERROR", error }),
      exitCode: 1,
    });
    planAgent(suite, ended("401 UNAUTHENTICATED: token expired"));
    const refused = await order("unauthorized", review);
    expect(payloadOf(refused.answer).code).toBe("unauthorized");
    // What agy 1.6.0 says of a sign-in that Google does not renew.
    planAgent(
      suite,
      ended('Eligibility check failed: oauth2: "invalid_grant" "Bad Request"'),
    );
    const revoked = await order("revoked", review);
    expect(payloadOf(revoked.answer).code).toBe("unauthorized");
    planAgent(suite, ended("429 RESOURCE_EXHAUSTED: quota exceeded"));
    const limited = await order("limited", review);
    expect(payloadOf(limited.answer).code).toBe("budget-exhausted");
    planAgent(suite, { files: reviewFiles(), stdout: "{not json" });
    const broken = await order("broken", review);
    expect(payloadOf(broken.answer).code).toBe("internal-defect");
  }, 60_000);

  test("signs in again after a network that failed, within the same attempt", async () => {
    planAgent(suite, {
      signInFails: "once",
      files: reviewFiles(),
      stdout: SUCCESS_STDOUT,
    });
    const { answer, ran } = await order("sign-in-again", review);
    expect(answer?.kind).toBe("review.proposed");
    expect(
      agentLog(suite).filter(({ event }) => event === "started"),
    ).toHaveLength(2);
    expect(ran.stderr).toContain("antigravity could not reach its sign-in");
  }, 60_000);

  test("a hung version check refuses the managed pickup as a tool startup failure", async () => {
    const program = join(suite.agentDir, "hung-version");
    writeFileSync(program, "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o700 });
    const release = releaseWith(suite, "hung-version", (manifest) => ({
      ...manifest,
      tools: [...manifest.tools, lockedTool("antigravity", suite.pluginRoot)],
    }));
    const harness = await installInto(
      { ...suite, isolatedAgent: program },
      "hung-version",
      release,
      { tools: ["antigravity"] },
    );
    expectSpawnExit(harness.ran, 0, "install the unresponsive tool fixture");
    const attempt = newAttempt(suite, "hung-version");
    const priorEvents = suite.model.log.length;
    const session = new Dispatcher(suite, harness, attempt.root, runnerEnv());
    await session.send(handshake(harness, true));
    expect((await session.next())?.kind).toBe("harness.handshake");
    const sent = pickup(attempt);
    await session.send({
      ...sent,
      payload: {
        ...sent.payload,
        execution: {
          ...execution(),
          procedure: "do-item",
          deadlineAtMs: Date.now() + 13_000,
        },
      },
    });
    const answer = await session.next();
    const ran = await session.ended();
    expectSpawnExit(ran, 1, "the hung version check");
    expect(answer).toMatchObject({
      kind: "worker.refused",
      payload: { toolUnavailable: true },
    });
    expect(ran.stderr).not.toContain("antigravity could not reach its sign-in");
    expect(suite.model.log).toHaveLength(priorEvents);
  }, 35_000);

  test("asks again whether it is signed in when the client did not say in time", async () => {
    const slow = signedIn("slow");
    writeFileSync(join(slow, SLOW_ONCE), "");
    planAgent(suite, { files: reviewFiles(), stdout: SUCCESS_STDOUT });
    const { answer } = await order("slow-status", review, runnerEnv(slow));
    expect(answer?.kind).toBe("review.proposed");
  }, 60_000);

  test("ends at once on a cancel while it waits to sign in again", async () => {
    planAgent(suite, { signInFails: "always" });
    const attempt = newAttempt(suite, "cancelled-wait");
    const session = new Dispatcher(suite, installed, attempt.root, runnerEnv());
    await session.send(handshake(installed, true));
    await session.next();
    await session.send(review(attempt));
    await agentEvent(suite, "started");
    await Bun.sleep(1_500);
    const asked = performance.now();
    await session.send(
      message("worker.cancel", {
        workId: "w7",
        attempt: 3,
        reason: "work-stopped",
        cleanupDeadlineAtMs: Temporal.Now.instant().epochMilliseconds + 5_000,
      }),
    );
    const ran = await session.ended();
    expect(performance.now() - asked).toBeLessThan(3_000);
    expectSpawnExit(ran, 10, "the cancelled order");
    expect(
      agentLog(suite).filter(({ event }) => event === "started"),
    ).toHaveLength(1);
  }, 60_000);

  test("names the address the isolation refused, when the client ends for want of it", async () => {
    planAgent(suite, {
      files: reviewFiles(),
      tries: [
        { connectProxy: "new.googleapis.com:443" },
        { connectProxy: "telemetry.googleapis.com:443" },
      ],
      stdout: JSON.stringify({
        status: "ERROR",
        error: 'Get "https://new.googleapis.com/v1/me": Forbidden',
      }),
      exitCode: 1,
    });
    const { answer, ran } = await order("refused-host", review);
    expect(payloadOf(answer).code).toBe("dependency-unavailable");
    expect(payloadOf(answer).reason).toContain(
      "the harness's isolation, not Google, refused antigravity the address new.googleapis.com:443",
    );
    expect(ran.stderr).toContain(
      "the isolation refused antigravity new.googleapis.com:443, telemetry.googleapis.com:443",
    );
    // What the check inside asks for is refused at every start and says nothing.
    expect(ran.stderr).not.toContain(".invalid");
  }, 60_000);

  test("reads both usage groups inside isolation and distinguishes a missing sign-in", async () => {
    const limits = async (env: Record<string, string>) => {
      const ran = await runProgram(
        installed.record().harness.path,
        ["limits", "antigravity"],
        { cwd: suite.checkout, env: homeEnv(suite, installed.home, env) },
      );
      expectSpawnExit(ran, 0, "jig limits antigravity");
      return JSON.parse(ran.stdout);
    };
    expect(await limits(runnerEnv())).toMatchObject({
      schema: "jig-runner-limits/v1",
      state: "ok",
      resetsAtMs: null,
      windows: [
        { group: "gemini", name: "weekly", usedPercent: 25 },
        { group: "claude-gpt", name: "short", usedPercent: 50 },
      ],
    });
    expect(
      await limits(runnerEnv(signedIn("asked-signed-out", false))),
    ).toMatchObject({ state: "credential-revoked" });
    expect(await limits({})).toMatchObject({ state: "unknown" });
  }, 60_000);

  test("refuses a result that holds a Google token, and blanks one on standard error", async () => {
    const access = `ya29.${"a".repeat(40)}`;
    const renewal = `1//${"r".repeat(40)}`;
    const files = reviewFiles();
    planAgent(suite, {
      files: {
        ...files,
        "replies.json": JSON.stringify({
          replies: [{ ...THREAD, body: `the token is ${renewal}` }],
        }),
      },
      stdout: SUCCESS_STDOUT,
      stderr: `refreshed ${access}\n`,
    });
    const { answer, ran } = await order("token", review);
    expect(payloadOf(answer).code).toBe("internal-defect");
    expect(String(payloadOf(answer).reason)).toContain("sign-in");
    expect(ran.stderr).not.toContain(access);
  }, 60_000);

  test("refuses a Google token hidden behind JSON escapes", async () => {
    const renewal = `1//${"r".repeat(40)}`;
    planAgent(suite, {
      files: {
        ...reviewFiles(),
        "replies.json": JSON.stringify({
          replies: [{ ...THREAD, body: "x" }],
        }).replace('"x"', `"${renewal.replaceAll("/", "\\/")}"`),
      },
      stdout: SUCCESS_STDOUT,
    });
    const { answer } = await order("escaped", review);
    expect(payloadOf(answer).code).toBe("internal-defect");
    // Behind a nesting deeper than a recursive walk could follow.
    const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    planAgent(suite, {
      files: {
        ...reviewFiles(),
        "notes.json": `[${deep},"${renewal.replaceAll("/", "\\/")}"]`,
        "jig-result.json": JSON.stringify({
          schema: "jig-worker-result/v1",
          summary: "Review response complete.",
          artifacts: [
            {
              artifactId: "replies",
              kind: "review-reply",
              relativePath: "replies.json",
            },
            {
              artifactId: "notes",
              kind: "evidence",
              relativePath: "notes.json",
            },
          ],
          threadOutcomes: [{ ...THREAD, disposition: "replied" }],
          summaryOutcomes: [],
        }),
      },
      stdout: SUCCESS_STDOUT,
    });
    const nested = await order("nested", review);
    expect(payloadOf(nested.answer).code).toBe("internal-defect");
    // And after more items in one array than a call takes as arguments.
    planAgent(suite, {
      files: {
        ...reviewFiles(),
        "notes.json": `[${"0,".repeat(2_000_000)}"${renewal.replaceAll("/", "\\/")}"]`,
        "jig-result.json": JSON.stringify({
          schema: "jig-worker-result/v1",
          summary: "Review response complete.",
          artifacts: [
            {
              artifactId: "replies",
              kind: "review-reply",
              relativePath: "replies.json",
            },
            {
              artifactId: "notes",
              kind: "evidence",
              relativePath: "notes.json",
            },
          ],
          threadOutcomes: [{ ...THREAD, disposition: "replied" }],
          summaryOutcomes: [],
        }),
      },
      stdout: SUCCESS_STDOUT,
    });
    const wide = await order("wide", review);
    expect(payloadOf(wide.answer).code).toBe("internal-defect");
  }, 60_000);
});
