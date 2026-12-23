// The real harness program, compiled once and installed outside this
// repository with a clean home: a set that is not the tested one starts
// nothing, and a dispatcher's order goes through to a proposal, a refusal, a
// cancel or a supersede, with nothing but frames on standard output. A
// prepared checkout, a snapshot or a plugin that is not the order's starts
// nothing. PATH leads only to programs that record being run.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { writeWorkingArtifact } from "../../plugin/artifact.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import type { InstallationRecord } from "../../../packages/harness/src/record.ts";
import { skipsIsolation } from "./isolated-host.ts";
import {
  agentEvent,
  agentLog,
  type Attempt,
  BASE,
  bindCheckout,
  HEAD,
  conflictPlan,
  Dispatcher,
  type Frame,
  handshake,
  isolatedProcesses,
  isSleeping,
  message,
  newAttempt,
  planAgent,
  waitForAttemptExit,
} from "./session.ts";
import {
  declare,
  type Home,
  homeEnv,
  installArgs,
  installInto,
  newHome,
  releaseWith,
  type Ran,
  runProgram,
  SIGN_IN,
  startSuite,
  type Suite,
} from "./suite.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const SLOW = 60_000;
const TOKEN = "forge-token-of-the-person";
const noIsolation = skipsIsolation("managed work orders");

describe.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "the agent runs in a POSIX process group and the fixtures are shell scripts",
  ),
)("the installed harness", () => {
  let suite: Suite;
  let installed: Home;

  beforeAll(async () => {
    suite = await startSuite({ managed: !noIsolation });
    const first = await installInto(suite, "first");
    expectSpawnExit(first.ran, 0, "jig install");
    installed = first;
    console.error(
      `harness end to end: built and compiled in ${Math.round(suite.buildMs)} ms`,
    );
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() => {
    declare(suite.forge, "unmanaged");
    planAgent(suite, { exitCode: 0 });
  });

  const env = (home: Home, extra: Record<string, string> = {}) =>
    homeEnv(suite, home.home, { GH_ENTERPRISE_TOKEN: TOKEN, ...extra });

  /** Runs the program installed in `home` in the checkout. */
  const jig = (home: Home, args: string[], input = ""): Promise<Ran> =>
    runProgram(home.record().harness.path, args, {
      cwd: suite.checkout,
      env: env(home),
      input,
    });

  /** No agent was started and nothing on PATH was run. */
  const expectNothingStarted = (): void => {
    expect(agentLog(suite)).toEqual([]);
    expect(existsSync(join(suite.decoys, "ran.log"))).toBe(false);
  };

  const expectRefused = (ran: Ran, exitCode: number, reason: string): void => {
    expectSpawnExit(ran, exitCode, reason);
    expect(ran.stderr).toContain(reason);
    expectNothingStarted();
  };

  /** Rewrites the installation record of `home`. */
  const editRecord = (
    home: Home,
    edit: (record: InstallationRecord) => InstallationRecord,
  ): void =>
    writeFileSync(home.recordFile, JSON.stringify(edit(home.record())));

  describe("a set that is not the tested one starts nothing", () => {
    const verify = (home: Home) => jig(home, ["verify"]);
    /** A home of its own, to be damaged. */
    const spare = async (name: string, release?: string): Promise<Home> => {
      const home = await installInto(suite, name, release);
      expectSpawnExit(home.ran, 0, "jig install");
      return home;
    };

    test("a swapped program", async () => {
      const home = await spare("swapped");
      const { path } = home.record().harness;
      const bytes = readFileSync(path);
      const at = bytes.indexOf("usage: jig verify");
      expect(at).toBeGreaterThan(0);
      bytes.write("USAGE", at);
      // Replaced, not written over: the install ran this program, and a busy file refuses a write.
      rmSync(path);
      writeFileSync(path, bytes, { mode: 0o555 });
      const ran = await verify(home);
      expectRefused(ran, 4, "the running harness is not the installed one");
      expect(ran.stderr).toContain(
        "jig: install the tested set again: use the plugin launcher with --release <directory> --trust-key <file> -- install",
      );
      // The same for a dispatcher: an error frame, and nothing else.
      const session = new Dispatcher(suite, home, suite.checkout);
      await session.send(handshake(home, true));
      const answer = await session.next();
      expect(answer?.kind).toBe("error");
      expect(answer?.payload.code).toBe("version-incompatible");
      expect(answer?.replyTo).toBe("harness.handshake");
      expectRefused(await session.ended(), 4, "jig: version-incompatible: ");
    });

    test("an altered manifest, whether or not the record was altered with it", async () => {
      const home = await spare("altered");
      const { path } = home.record().manifest;
      const altered = readFileSync(path, "utf8").replace(
        "harness.handshake",
        "harness.handshakes",
      );
      chmodSync(path, 0o644);
      writeFileSync(path, altered);
      expectRefused(await verify(home), 4, "the release manifest was changed");
      editRecord(home, (record) => ({
        ...record,
        manifest: { path, digest: digestOf(altered) },
      }));
      expectRefused(
        await verify(home),
        4,
        "the release manifest's signature is wrong",
      );
    });

    test("a manifest another key signed", async () => {
      const { privateKey } = generateKeyPairSync("ed25519");
      const release = releaseWith(suite, "foreign", (m) => m, privateKey);
      const { ran, recordFile } = await installInto(suite, "foreign", release);
      expectRefused(ran, 4, "the release manifest is signed by another key");
      expect(existsSync(recordFile)).toBe(false);
    });

    test("an older release, which leaves the newer one in force", async () => {
      const release = releaseWith(suite, "older", (m) => ({
        ...m,
        sequence: 2,
      }));
      const before = readFileSync(installed.recordFile, "utf8");
      expectRefused(
        await jig(installed, installArgs(suite, release)),
        4,
        "release 2 is not newer than the installed release 3",
      );
      expect(readFileSync(installed.recordFile, "utf8")).toBe(before);
      expectSpawnExit(await jig(installed, ["verify"]), 0, "jig verify");
    });

    test("a release without the operation", async () => {
      const release = releaseWith(suite, "narrow", (m) => ({
        ...m,
        harness: {
          ...m.harness,
          operations: m.harness.operations.filter(
            (operation) => operation !== "conflict.resolve",
          ),
        },
      }));
      const home = await spare("narrow", release);
      planAgent(suite, conflictPlan());
      const attempt = newAttempt(suite, "narrow");
      const session = new Dispatcher(suite, home, attempt.root);
      await session.send(handshake(home, true));
      expect((await session.next())?.kind).toBe("harness.handshake");
      await session.send(attempt.order());
      expect((await session.next())?.kind).toBe("worker.refused");
      expectSpawnExit(
        await session.ended(),
        4,
        "does not have conflict.resolve",
      );
      expect(agentLog(suite)).toEqual([]);
    });

    test("a plugin that drifted, for managed work", async () => {
      const added = join(suite.pluginRoot, "added.md");
      writeFileSync(added, "one more file\n");
      try {
        expectRefused(
          await jig(installed, ["verify", "--managed"]),
          4,
          "is not the one tested with this harness",
        );
        expectSpawnExit(await jig(installed, ["verify"]), 0, "jig verify");
        const session = new Dispatcher(suite, installed, suite.checkout);
        await session.send(handshake(installed, true));
        expect((await session.next())?.payload.code).toBe(
          "version-incompatible",
        );
        expectRefused(await session.ended(), 4, "is not the one tested");
      } finally {
        rmSync(added);
      }
    });

    test("a missing installed tool is reported before an order can run", async () => {
      const home = await spare("missing-program");
      editRecord(home, (record) => ({
        ...record,
        tools: record.tools.map((tool) => ({
          ...tool,
          program: join(home.home, "missing-program"),
        })),
      }));
      const session = new Dispatcher(suite, home, suite.checkout);
      await session.send(handshake(home, true));
      expect((await session.next())?.payload).toMatchObject({
        code: "version-incompatible",
        details: { toolUnavailable: true },
      });
      expectRefused(await session.ended(), 4, "is missing");
    });

    test.each([
      ["expectedManifestDigest", "another release manifest"],
      ["expectedPackageDigest", "another harness build"],
    ])("a caller that expects another %s", async (field, reason) => {
      const session = new Dispatcher(suite, installed, suite.checkout);
      await session.send(
        handshake(installed, true, { [field]: digestOf("another") }),
      );
      expect((await session.next())?.payload.code).toBe("version-incompatible");
      expectRefused(await session.ended(), 4, reason);
    });
  });

  describe("a session's frames", () => {
    /** `frame` padded with spaces to `size` bytes, its newline included. */
    const padded = (frame: unknown, size: number): string => {
      const body = JSON.stringify(frame);
      return `${body}${" ".repeat(size - Buffer.byteLength(body) - 1)}\n`;
    };

    test("a plugin's handshake followed by the end of the input exits 0", async () => {
      const session = new Dispatcher(suite, installed, suite.checkout);
      await session.raw(padded(handshake(installed, false), 16 * 1024));
      expect(await session.next()).toMatchObject({
        kind: "harness.handshake",
        replyTo: "harness.handshake",
        payload: {
          harnessDigest: installed.record().harness.digest,
          protocolVersion: 1,
          supportedWorkflows: [
            "pickup",
            "conflict.resolve",
            "review.respond",
            "ci.repair",
            "followup.execute",
          ],
          ready: true,
        },
      });
      await session.close();
      const ran = await session.ended();
      expectSpawnExit(ran, 0, "handshake only");
      expect(session.printed).toHaveLength(1);
    });

    test("a handshake one byte over its cap is refused", async () => {
      const session = new Dispatcher(suite, installed, suite.checkout);
      await session.raw(padded(handshake(installed, false), 16 * 1024 + 1));
      expect((await session.next())?.payload.code).toBe("invalid-request");
      expectRefused(await session.ended(), 2, "larger than 16384 bytes");
    });

    test("an order of exactly 64 KiB is read, and one byte more is not", async () => {
      const attempt = newAttempt(suite, "boundary");
      const order = attempt.order();
      const fits = new Dispatcher(suite, installed, attempt.root);
      await fits.send(handshake(installed, false));
      await fits.next();
      await fits.raw(padded(order, 64 * 1024));
      // The order was read: it is refused for what it asks, by its own name.
      expect(await fits.next()).toMatchObject({
        kind: "worker.refused",
        replyTo: order.id,
        payload: { workId: "w7", attempt: 3, code: "effect-forbidden" },
      });
      expectRefused(await fits.ended(), 1, "needs a managed handshake");
      const over = new Dispatcher(suite, installed, attempt.root);
      await over.send(handshake(installed, true));
      await over.next();
      await over.raw(padded(order, 64 * 1024 + 1));
      expect((await over.next())?.payload.code).toBe("invalid-request");
      expectRefused(await over.ended(), 2, "larger than 65536 bytes");
    });

    test("a frame after the session's answer ends it as malformed input", async () => {
      const attempt = newAttempt(suite, "trailing");
      const order = attempt.order();
      const session = new Dispatcher(suite, installed, attempt.root);
      await session.send(handshake(installed, false));
      await session.next();
      const extra = handshake(installed, false);
      await session.raw(`${JSON.stringify(order)}\n${JSON.stringify(extra)}\n`);
      expect(await session.next()).toMatchObject({
        kind: "worker.refused",
        replyTo: order.id,
      });
      expectRefused(
        await session.ended(),
        2,
        "a frame came after the session's answer",
      );
    });

    test.each([
      [
        "an order before the handshake",
        () => newAttempt(suite, "early").order(),
      ],
      ["a message of another audience", () => message("work.claim", {})],
      ["no object", () => [1]],
    ])("%s is refused", async (_name, frame) => {
      const session = new Dispatcher(suite, installed, suite.checkout);
      await session.send(frame());
      expect((await session.next())?.payload.code).toBe("invalid-request");
      expectRefused(await session.ended(), 2, "jig: invalid-request: ");
    });

    test("a session without a handshake ends after two seconds, its input still open", async () => {
      const session = new Dispatcher(suite, installed, suite.checkout);
      expect((await session.next())?.payload.reason).toContain("no handshake");
      expectRefused(
        await session.ended(),
        2,
        "no handshake came within 2000 ms",
      );
    });
  });

  describe.skipIf(noIsolation)("a work order", () => {
    const SECRETS = {
      GH_TOKEN: "secret-1",
      GITHUB_TOKEN: "secret-2",
      LINEAR_API_KEY: "secret-3",
      SSH_AUTH_SOCK: "/run/agent.sock",
      NODE_PATH: "/tmp/loaded",
      BUN_INSTALL: "/tmp/bun",
      OPENAI_API_KEY: "not for this tool",
      CLAUDE_CONFIG_DIR: "/home/person/.claude",
      HTTPS_PROXY: "http://127.0.0.1:9",
    };

    /** A managed session with its order sent. */
    const begin = async (
      attempt: Attempt,
      order: Frame | (() => Frame) = attempt.order(),
    ) => {
      const session = new Dispatcher(suite, installed, attempt.root, SECRETS);
      await session.send(handshake(installed, true));
      expect((await session.next())?.kind).toBe("harness.handshake");
      // Built once the harness answered, for an order whose deadline is a time.
      await session.send(typeof order === "function" ? order() : order);
      return session;
    };
    /** Answers the harness's question whether the evidence still stands. */
    const answerRefresh = async (
      session: Dispatcher,
      kind: string,
      payload: Record<string, unknown>,
    ) => {
      const asked = await session.next();
      expect(asked?.kind).toBe("worker.evidence.refresh");
      expect(asked?.payload).toEqual({
        workId: "w7",
        attempt: 3,
        knownEvidenceRevision: 81,
      });
      await session.send({
        ...message(kind, { workId: "w7", attempt: 3, ...payload }, "answer"),
        replyTo: asked?.id,
      });
    };
    /** Nothing of the attempt is left: not the isolation, and not what the agent started and let go of. */
    const expectNoneLeft = (): void => {
      expect(isolatedProcesses(suite)).toEqual([]);
      const slept = agentLog(suite).flatMap(({ sleep }) => sleep ?? []);
      expect(slept.filter(isSleeping)).toEqual([]);
    };
    const cancel = (cleanupMs: number, edit: Record<string, unknown> = {}) =>
      message("worker.cancel", {
        workId: "w7",
        attempt: 3,
        reason: "work-stopped",
        cleanupDeadlineAtMs:
          Temporal.Now.instant().epochMilliseconds + cleanupMs,
        ...edit,
      });

    test("goes from a verified snapshot to a proposal the harness measured", async () => {
      planAgent(suite, { ...conflictPlan(), leaves: "a marked process" });
      const attempt = newAttempt(suite, "round-trip");
      const session = await begin(attempt);
      await answerRefresh(session, "worker.evidence.updated", {
        snapshot: attempt.deliver("second.json", {
          evidenceRevision: 82,
          observedAtMs: 1_765_900_100_000,
        }),
      });
      const proposal = await session.next();
      const digest = digestOf("diff --git a/x b/x\n");
      expect(proposal).toMatchObject({
        kind: "conflict.proposed",
        replyTo: "ord-1",
        payload: {
          workId: "w7",
          attempt: 3,
          evidenceRevision: 81,
          expectedHeadSha: HEAD,
          patchDigest: digest,
          artifacts: [
            {
              artifactId: "patch-1",
              kind: "patch",
              relativePath: "changes.patch",
              digest,
              sizeBytes: 19,
            },
          ],
          checksPassed: true,
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            tokenBreakdown: [
              {
                provider: "anthropic",
                model: "claude-sonnet-5-5",
                stage: "conflict.resolve",
                cacheReadTokens: 7,
              },
            ],
          },
        },
      });
      const ran = await session.ended();
      expectSpawnExit(ran, 0, "a proposed order");
      // Handshake, refresh and proposal, although the agent printed more.
      expect(session.printed).toHaveLength(3);
      const [started, left] = agentLog(suite);
      expect(left?.event).toBe("left");
      expectNoneLeft();
      expect(started?.input).toContain(suite.pluginRoot);
      expect(started?.cwd).toBe(join(attempt.root, "worktrees", "w7-a3"));
      expect(started?.input).toContain("untrusted data");
      expect(started?.input).toContain(
        join(attempt.root, "snapshots/first.json"),
      );
      const given = started?.env as Record<string, string>;
      expect(given.CLAUDE_CODE_OAUTH_TOKEN).toBe(SIGN_IN);
      const { HTTPS_PROXY: proxy, ...forbidden } = SECRETS;
      expect(given.HTTPS_PROXY).not.toBe(proxy);
      for (const name of Object.keys(forbidden))
        expect(given).not.toHaveProperty(name);
      expect(given.JIG_MANAGED_WORKER).toBe("1");
      expect(given.GIT_ALLOW_PROTOCOL).toBe("file");
      expect(ran.stderr).toContain("jig: isolation verified: ");
      expect(suite.forge.requests).toEqual([]);
      expect(existsSync(join(suite.decoys, "ran.log"))).toBe(false);
    });

    test("ends a process that left the agent's group and dropped its environment", async () => {
      planAgent(suite, { ...conflictPlan(), leaves: "an unmarked process" });
      const session = await begin(newAttempt(suite, "held"));
      await answerRefresh(session, "worker.evidence.superseded", {
        currentEvidenceRevision: 90,
        reason: "The head moved.",
      });
      const started = performance.now();
      expectSpawnExit(await session.ended(), 10, "an order whose pipe is held");
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(agentLog(suite)[1]?.event).toBe("left");
      expectNoneLeft();
    });

    test("is refused when the plugin changed after the handshake", async () => {
      const attempt = newAttempt(suite, "drifted");
      const session = new Dispatcher(suite, installed, attempt.root, SECRETS);
      await session.send(handshake(installed, true));
      expect((await session.next())?.kind).toBe("harness.handshake");
      const added = join(suite.pluginRoot, "added.md");
      writeFileSync(added, "one more file\n");
      try {
        await session.send(attempt.order());
        expect(await session.next()).toMatchObject({
          kind: "worker.refused",
          payload: { code: "version-incompatible" },
        });
        expectRefused(await session.ended(), 4, "is not the one tested");
      } finally {
        rmSync(added);
      }
    });

    test("is refused in the agent's words when the agent declines", async () => {
      planAgent(suite, {
        files: {
          "jig-result.json": JSON.stringify({
            schema: "jig-worker-result/v1",
            refused: {
              code: "outside-scope",
              reason: "Needs a schema change.",
            },
          }),
        },
      });
      const session = await begin(newAttempt(suite, "declined"));
      expect(await session.next()).toMatchObject({
        kind: "worker.refused",
        replyTo: "ord-1",
        payload: {
          workId: "w7",
          attempt: 3,
          code: "outside-scope",
          reason: "Needs a schema change.",
        },
      });
      expectSpawnExit(await session.ended(), 1, "a declined order");
    });

    test("is refused inside another managed worker", async () => {
      const attempt = newAttempt(suite, "nested");
      const session = new Dispatcher(suite, installed, attempt.root, {
        JIG_MANAGED_WORKER: "1",
      });
      await session.send(handshake(installed, true));
      expect((await session.next())?.kind).toBe("harness.handshake");
      await session.send(attempt.order());
      expect((await session.next())?.payload.code).toBe("effect-forbidden");
      expectRefused(await session.ended(), 1, "jig: effect-forbidden: ");
    });

    test("is superseded without a proposal", async () => {
      planAgent(suite, conflictPlan());
      const session = await begin(newAttempt(suite, "superseded"));
      await answerRefresh(session, "worker.evidence.superseded", {
        currentEvidenceRevision: 90,
        reason: "The head moved.",
      });
      expect(await session.next()).toBeUndefined();
      expectSpawnExit(await session.ended(), 10, "a superseded order");
    });

    test("is refused with the dispatcher's own reason when it cannot confirm the evidence", async () => {
      planAgent(suite, conflictPlan());
      const session = await begin(newAttempt(suite, "no-answer"));
      const asked = await session.next();
      await session.send({
        ...message("error", { code: "rate-limited", reason: "Ask later." }),
        replyTo: asked?.id,
      });
      expect((await session.next())?.payload).toMatchObject({
        code: "dependency-unavailable",
        reason:
          "the dispatcher could not refresh the evidence (rate-limited: Ask later.)",
      });
      expectSpawnExit(await session.ended(), 1, "an unrefreshed order");
    });

    test("is refused when the refreshed evidence says something else", async () => {
      planAgent(suite, conflictPlan());
      const attempt = newAttempt(suite, "changed");
      const session = await begin(attempt);
      await answerRefresh(session, "worker.evidence.updated", {
        snapshot: attempt.deliver("second.json", {
          evidenceRevision: 82,
          failedChecks: [],
        }),
      });
      expect((await session.next())?.payload.code).toBe("stale-revision");
      expectSpawnExit(await session.ended(), 1, "changed evidence");
    });

    test(
      "is refused when nobody confirms the evidence",
      async () => {
        planAgent(suite, conflictPlan());
        const session = await begin(newAttempt(suite, "unconfirmed"));
        expect((await session.next())?.kind).toBe("worker.evidence.refresh");
        expect((await session.next())?.payload.code).toBe(
          "dependency-unavailable",
        );
        expectSpawnExit(await session.ended(), 1, "an unconfirmed order");
      },
      SLOW,
    );

    test("ends a cancelled order before starting its agent", async () => {
      planAgent(suite, { stays: "until signalled" });
      const attempt = newAttempt(suite, "cancelled-before-start");
      const session = new Dispatcher(suite, installed, attempt.root);
      await session.send(handshake(installed, true));
      expect((await session.next())?.kind).toBe("harness.handshake");
      const order = attempt.order();
      await session.raw(
        `${JSON.stringify(order)}\n${JSON.stringify(cancel(10_000))}\n`,
      );
      expect(await session.next()).toBeUndefined();
      expectSpawnExit(await session.ended(), 10, "a cancelled order");
      expect(agentLog(suite)).toEqual([]);
    });

    test("ends with everything the agent started when it is cancelled", async () => {
      planAgent(suite, {
        stays: "until signalled",
        leaves: "an unmarked process",
      });
      const session = await begin(newAttempt(suite, "cancelled"));
      const { sleep } = await agentEvent(suite, "staying");
      expect(isolatedProcesses(suite).length).toBeGreaterThan(0);
      expect(isSleeping(sleep)).toBe(true);
      // Another attempt's cancel changes nothing.
      await session.send(cancel(10_000, { attempt: 2 }));
      await session.send(cancel(10_000));
      expect(await session.next()).toBeUndefined();
      const ran = await session.ended();
      expectSpawnExit(ran, 10, "a cancelled order");
      expect(ran.stderr).toContain("another work or attempt was not obeyed");
      expectNoneLeft();
    });

    test.each([
      ["agent", { stays: "until killed" }, 1],
      [
        "correction",
        { ...conflictPlan({ summary: 1 }), correctionStays: "until killed" },
        2,
      ],
    ] as const)(
      "leaves nothing when the harness itself is killed during its %s",
      async (name, plan, starts) => {
        planAgent(suite, { ...plan, leaves: "an unmarked process" });
        const session = await begin(newAttempt(suite, `killed-${name}`));
        await agentEvent(suite, "staying");
        await session.killed();
        const started = agentLog(suite).filter(
          (one) => one.event === "started",
        );
        expect(started).toHaveLength(starts);
        await waitForAttemptExit(suite, 10_000);
        expectNoneLeft();
      },
      SLOW,
    );

    test(
      "kills an agent that will not end before the cleanup deadline",
      async () => {
        planAgent(suite, { stays: "until killed" });
        const session = await begin(newAttempt(suite, "stubborn"));
        await agentEvent(suite, "staying");
        const cleanup = cancel(1_500);
        await session.send(cleanup);
        // However often the harness is told to end, it ends the agent first.
        expectSpawnExit(await session.stopped(), 10, "a stubborn agent");
        expect(Temporal.Now.instant().epochMilliseconds).toBeLessThanOrEqual(
          cleanup.payload.cleanupDeadlineAtMs as number,
        );
        expectNoneLeft();
      },
      SLOW,
    );

    test("ends the agent when the dispatcher goes away", async () => {
      planAgent(suite, { stays: "until signalled" });
      const session = await begin(newAttempt(suite, "abandoned"));
      await agentEvent(suite, "staying");
      await session.close();
      expectSpawnExit(await session.ended(), 10, "an abandoned order");
      expectNoneLeft();
    });

    test(
      "ends the agent although nobody reads its output any more",
      async () => {
        planAgent(suite, { stays: "until killed" });
        const session = await begin(newAttempt(suite, "vanished"));
        await agentEvent(suite, "staying");
        const exitCode = await session.vanish();
        expectNoneLeft();
        expect(exitCode).toBe(10);
      },
      SLOW,
    );

    test("ends the agent at the deadline and says so", async () => {
      planAgent(suite, { stays: "until signalled" });
      const attempt = newAttempt(suite, "late");
      const session = await begin(attempt, () =>
        attempt.order(
          {},
          { deadlineAtMs: Temporal.Now.instant().epochMilliseconds + 1_500 },
        ),
      );
      expect((await session.next())?.payload.code).toBe("deadline-passed");
      expectSpawnExit(await session.ended(), 1, "a late order");
      expectNoneLeft();
    });

    /** Every refusal before the agent starts. */
    test.each<[string, string, (attempt: Attempt) => Frame]>([
      [
        "a snapshot with other bytes",
        "invalid-request",
        (attempt) => {
          const file = join(attempt.root, "snapshots/first.json");
          chmodSync(file, 0o644);
          appendFileSync(file, " ");
          chmodSync(file, 0o444);
          return attempt.order();
        },
      ],
      [
        "a snapshot that can still be written",
        "invalid-request",
        (attempt) => {
          chmodSync(join(attempt.root, "snapshots/first.json"), 0o644);
          return attempt.order();
        },
      ],
      [
        "a snapshot from another generation",
        "stale-revision",
        (attempt) =>
          attempt.order({
            snapshot: attempt.deliver("other.json", { authorityGeneration: 6 }),
          }),
      ],
      [
        "a snapshot of another commit",
        "stale-revision",
        (attempt) => attempt.order({ headSha: "c".repeat(40) }),
      ],
      [
        "a deadline that has passed",
        "deadline-passed",
        (attempt) => attempt.order({}, { deadlineAtMs: 1_765_900_600_000 }),
      ],
      [
        "a model no installed tool runs",
        "dependency-unavailable",
        (attempt) => attempt.order({}, { model: "llama-3" }),
      ],
      [
        "a workspace above the attempt",
        "invalid-request",
        (attempt) => attempt.order({}, { workspaceRef: "../round-trip" }),
      ],
      [
        "an output directory an earlier attempt used",
        "invalid-request",
        (attempt) => {
          mkdirSync(attempt.outputDir, { recursive: true });
          writeFileSync(join(attempt.outputDir, "left.txt"), "");
          return attempt.order();
        },
      ],
      [
        "an output directory inside the workspace",
        "invalid-request",
        (attempt) => attempt.order({}, { outputDir: "worktrees/w7-a3/out" }),
      ],
      [
        "a workspace at another commit",
        "stale-revision",
        (attempt) => {
          const order = attempt.order();
          bindCheckout(attempt.root, BASE);
          return order;
        },
      ],
      [
        "a workspace of another repository",
        "stale-revision",
        (attempt) => {
          const order = attempt.order();
          bindCheckout(attempt.root, HEAD, "other/repo");
          return order;
        },
      ],
      [
        "a workspace that is not a git checkout",
        "stale-revision",
        (attempt) => {
          const order = attempt.order();
          rmSync(join(attempt.root, "worktrees", "w7-a3", ".git"));
          return order;
        },
      ],
      [
        "a workspace without the order's base commit",
        "stale-revision",
        (attempt) => {
          const order = attempt.order();
          rmSync(
            join(
              attempt.root,
              "git",
              "objects",
              BASE.slice(0, 2),
              BASE.slice(2),
            ),
          );
          return order;
        },
      ],
      [
        "a workspace with an untracked file",
        "stale-revision",
        (attempt) => {
          const order = attempt.order();
          writeFileSync(
            join(attempt.root, "worktrees", "w7-a3", "earlier.txt"),
            "earlier work\n",
          );
          return order;
        },
      ],
      [
        "a workspace whose origin is another forge",
        "stale-revision",
        (attempt) => {
          const order = attempt.order();
          writeFileSync(
            join(attempt.root, "git", "config"),
            '[remote "origin"]\n\turl = https://other.example/acme/app.git\n',
          );
          return order;
        },
      ],
      [
        "a workspace whose origin is a local path",
        "stale-revision",
        (attempt) => {
          const order = attempt.order();
          writeFileSync(
            join(attempt.root, "git", "config"),
            '[remote "origin"]\n\turl = /srv/repos/acme/app.git\n',
          );
          return order;
        },
      ],
    ])("%s starts nothing", async (name, code, make) => {
      const attempt = newAttempt(suite, `refused-${name.replaceAll(" ", "-")}`);
      const session = await begin(attempt, make(attempt));
      expect(await session.next()).toMatchObject({
        kind: "worker.refused",
        payload: { code },
      });
      expectRefused(
        await session.ended(),
        code === "invalid-request" ? 2 : 1,
        `jig: ${code}: `,
      );
    });
  });

  describe("through the plugin's launcher", () => {
    let runtime: string;
    /** The plugin as a machine installs it, where no checkout is above it. */
    beforeAll(() => {
      const artifact = join(suite.scratch, "artifact");
      writeWorkingArtifact(ROOT, artifact);
      runtime = join(artifact, "plugin", "runtime");
    });

    /** The launcher a skill starts, with options of its own before the harness's arguments. */
    const launch = (
      home: Home,
      args: string[],
      named: string[] = [],
    ): Promise<Ran> =>
      runProgram(
        process.execPath,
        [
          "--no-env-file",
          `--config=${join(runtime, "bunfig.toml")}`,
          join(runtime, "standalone-harness.ts"),
          ...named,
          "--operation",
          "harness.handshake",
          "--",
          ...args,
        ],
        { cwd: suite.checkout, env: env(home) },
      );

    test("a harness named by its caller runs when the record names the same set, and not without a record", async () => {
      const { harness, manifest, trustedKey } = installed.record();
      const named = [
        ...["--harness", harness.path, "--digest", harness.digest],
        ...["--manifest", manifest.path, "--key", trustedKey],
      ];
      const ran = await launch(installed, ["verify"], named);
      expectSpawnExit(ran, 0, "a named harness");
      const bare = newHome(suite, "no-record");
      expectRefused(
        await launch(bare, ["verify"], named),
        4,
        "jig: version-incompatible: ",
      );
      expect(existsSync(bare.recordFile)).toBe(false);
    });

    test("installs a release folder only once it checked the folder itself", async () => {
      const home = newHome(suite, "launcher-install");
      const release = suite.release;
      const checked = ["--release", release, "--trust-key"];
      const ran = await launch(home, installArgs(suite, release), [
        ...checked,
        join(release, "release.pub"),
      ]);
      expectSpawnExit(ran, 0, "an install through the launcher");
      expect(home.record().harness.digest).toBe(
        installed.record().harness.digest,
      );
    });

    test("never runs a program a release folder holds in place of the signed one", async () => {
      const release = join(suite.scratch, "releases", "swapped");
      mkdirSync(release, { recursive: true, mode: 0o700 });
      for (const file of ["manifest.json", "release.pub"])
        writeFileSync(
          join(release, file),
          readFileSync(join(suite.release, file)),
          { mode: 0o644 },
        );
      const marker = join(release, "ran");
      const program = join(release, `jig-${process.platform}-${process.arch}`);
      writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      const home = newHome(suite, "launcher-swapped");
      const ran = await launch(home, installArgs(suite, release), [
        ...["--release", release, "--trust-key"],
        join(release, "release.pub"),
      ]);
      expectRefused(ran, 4, "names another harness build");
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(home.recordFile)).toBe(false);
    });

    test("a record of another build starts nothing", async () => {
      const home = await installInto(suite, "launched-altered");
      editRecord(home, (record) => ({
        ...record,
        harness: { ...record.harness, digest: digestOf("another") },
      }));
      const ran = await launch(home, ["verify"]);
      expectRefused(ran, 4, "jig: version-incompatible: ");
    });
  });

  test("a second install keeps the last two releases and no leftovers", async () => {
    const home = await installInto(suite, "upgraded");
    const release = releaseWith(suite, "newer", (m) => ({ ...m, sequence: 4 }));
    expectSpawnExit(await jig(home, installArgs(suite, release)), 0, "upgrade");
    const { sequence, manifest } = home.record();
    expect(sequence).toBe(4);
    expect(digestOf(readFileSync(manifest.path))).toBe(manifest.digest);
    const kept = readdirSync(join(home.home, ".jig", "harness")).sort();
    expect(kept.filter((name) => /^[0-9a-f]{64}$/.test(name))).toHaveLength(2);
    expect(kept.at(-1)).toBe("installation.json");
    expectSpawnExit(await jig(home, ["verify", "--managed"]), 0, "jig verify");
  });
});
