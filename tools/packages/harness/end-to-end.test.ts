// The real harness program, compiled once and installed outside this
// repository with a clean home: an unmanaged run starts with no request but
// the forge reads; a set that is not the tested one, or a repository that is
// managed, starts nothing; and a dispatcher's order goes through to a
// proposal, a refusal, a cancel or a supersede, with nothing but frames on
// standard output. PATH leads only to programs that record being run.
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
import {
  agentEvent,
  agentLog,
  type Attempt,
  conflictPlan,
  Dispatcher,
  type Frame,
  handshake,
  isAlive,
  message,
  newAttempt,
  planAgent,
} from "./session.ts";
import {
  CONTENTS_PATH,
  declare,
  FORGE_HOST,
  type Home,
  homeEnv,
  installArgs,
  installInto,
  newHome,
  RECORD_PATH,
  REGISTRY_PATH,
  releaseWith,
  type Ran,
  REPOSITORY,
  runProgram,
  startSuite,
  type Suite,
} from "./suite.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const SLOW = 60_000;
const TOKEN = "forge-token-of-the-person";

describe.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "the agent runs in a POSIX process group and the fixtures are shell scripts",
  ),
)("the installed harness", () => {
  let suite: Suite;
  let installed: Home;

  beforeAll(async () => {
    suite = await startSuite();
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

  describe("run without a hub", () => {
    test("a skill starts with the person's own credentials and no request but the forge reads", async () => {
      const ran = await jig(installed, ["run", "do-item", "#12"]);
      expectSpawnExit(ran, 0, "jig run do-item");
      const [started] = agentLog(suite);
      expect(started?.args).toEqual([
        "-p",
        "--plugin-dir",
        suite.pluginRoot,
        "/jig:do-item #12",
      ]);
      expect(started?.cwd).toBe(suite.checkout);
      expect(started?.env).toMatchObject({ GH_ENTERPRISE_TOKEN: TOKEN });
      expect(suite.forge.requests).toEqual(
        [
          `/repos/${REPOSITORY.owner}/${REPOSITORY.name}`,
          REGISTRY_PATH,
          CONTENTS_PATH,
          RECORD_PATH,
        ].map((path) => ({ path, authorization: `Bearer ${TOKEN}` })),
      );
      expect(existsSync(join(suite.decoys, "ran.log"))).toBe(false);
    });

    test("a skill's request gets one JSON answer, and the tool's output stays off standard output", async () => {
      planAgent(suite, { exitCode: 3, stdout: "words for a person\n" });
      const request = {
        schema: "jig-local-request/v1",
        id: "r1",
        workflow: "followup",
        args: ["7"],
        cwd: suite.checkout,
      };
      const ran = await jig(
        installed,
        ["run", "--request"],
        `${JSON.stringify(request)}\n`,
      );
      expectSpawnExit(ran, 1, "jig run --request");
      expect(ran.stdout).toBe(
        `${JSON.stringify({ schema: "jig-local-result/v1", id: "r1", ok: true, tool: "claude-code", exitCode: 3 })}\n`,
      );
      expect(ran.stderr).toContain("words for a person");
      expect(agentLog(suite)[0]?.args).toContain("/jig:followup 7");
    });

    test("a skill's request that cannot be done is answered with the refusal", async () => {
      declare(suite.forge, "managed");
      const request = {
        schema: "jig-local-request/v1",
        id: "r2",
        workflow: "do-item",
        args: ["#12"],
        cwd: suite.checkout,
      };
      for (const [input, id, code, exitCode] of [
        [JSON.stringify(request), "r2", "authority-unverified", 1],
        [
          JSON.stringify({ ...request, force: true }),
          null,
          "invalid-request",
          2,
        ],
        ["", null, "invalid-request", 2],
        [
          `${JSON.stringify(request)}\n${JSON.stringify(request)}`,
          null,
          "invalid-request",
          2,
        ],
      ] as const) {
        const ran = await jig(installed, ["run", "--request"], `${input}\n`);
        expectRefused(ran, exitCode, `jig: ${code}: `);
        expect(JSON.parse(ran.stdout)).toMatchObject({
          schema: "jig-local-result/v1",
          id,
          ok: false,
          code,
        });
      }
    });

    test("a managed repository is refused before the tool starts", async () => {
      declare(suite.forge, "managed");
      expectRefused(
        await jig(installed, ["run", "drive-pr", "7"]),
        1,
        "jig: authority-unverified: forge.example/acme/app is managed by a hub",
      );
    });

    test("a forge that cannot be asked refuses", async () => {
      suite.forge.answers.set(REGISTRY_PATH, { status: 503 });
      expectRefused(
        await jig(installed, ["run", "drive-pr", "7"]),
        1,
        "its owner's registry could not be read (status 503)",
      );
    });

    test("a run inside a managed worker is refused", async () => {
      const ran = await runProgram(
        installed.record().harness.path,
        ["run", "do-item", "12"],
        {
          cwd: suite.checkout,
          env: env(installed, { JIG_MANAGED_WORKER: "1" }),
        },
      );
      expectRefused(ran, 1, "jig: effect-forbidden: ");
      expect(suite.forge.requests).toEqual([]);
    });

    test("a repository the arguments name is proven as the checkout is", async () => {
      const named = `${FORGE_HOST}/other/managed`;
      for (const argument of [
        `https://${named}/pull/3`,
        "look at other/managed#3 first",
        "--repo=other/managed",
      ])
        expectRefused(
          await jig(installed, ["run", "drive-pr", argument]),
          1,
          `jig: authority-unverified: ${named}: the forge did not show it`,
        );
      expectRefused(
        await jig(installed, ["run", "drive-pr", "https://tracker.example/7"]),
        1,
        "names no repository on a forge",
      );
      const own = `https://${FORGE_HOST}/${REPOSITORY.owner}/${REPOSITORY.name}/pull/3`;
      expectSpawnExit(await jig(installed, ["run", "drive-pr", own]), 0, own);
    });

    test("no variable sends gh, or the credential, anywhere else", async () => {
      const ran = await runProgram(
        installed.record().harness.path,
        ["run", "do-item", "fix it"],
        {
          cwd: suite.checkout,
          env: env(installed, {
            GH_REPO: "other/managed",
            GH_HOST: "other.example",
            // Nothing listens there: a request sent through it gets no answer.
            HTTP_PROXY: "http://127.0.0.1:9",
            BUN_INSTALL: "/opt/bun",
            BUN_INSTALL_CACHE_DIR: "/opt/bun/cache",
          }),
        },
      );
      expectSpawnExit(ran, 0, "jig run do-item");
      const given = agentLog(suite)[0]?.env;
      expect(given).not.toHaveProperty("GH_REPO");
      expect(given).not.toHaveProperty("GH_HOST");
      expect(given).toMatchObject({ HTTP_PROXY: "http://127.0.0.1:9" });
    });

    test.each([
      ["BUN_OPTIONS", "--no-deprecation"],
      ["NODE_OPTIONS", "--no-deprecation"],
      ["BUN_CONFIG_VERBOSE_FETCH", "curl"],
      ["BUN_INSPECT_CONNECT_TO", "ws://127.0.0.1:9"],
    ])("a harness started with %s refuses", async (name, value) => {
      const ran = await runProgram(
        installed.record().harness.path,
        ["run", "do-item", "12"],
        {
          cwd: suite.checkout,
          env: env(installed, { [name]: value }),
        },
      );
      expectRefused(ran, 2, `${name} is set`);
    });
  });

  describe("a set that is not the tested one starts nothing", () => {
    const run = (home: Home) => jig(home, ["run", "do-item", "12"]);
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
      const at = bytes.indexOf("usage: jig stdio");
      expect(at).toBeGreaterThan(0);
      bytes.write("USAGE", at);
      chmodSync(path, 0o755);
      writeFileSync(path, bytes);
      chmodSync(path, 0o555);
      const ran = await run(home);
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
      expectRefused(await run(home), 4, "the release manifest was changed");
      editRecord(home, (record) => ({
        ...record,
        manifest: { path, digest: digestOf(altered) },
      }));
      expectRefused(
        await run(home),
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
        harness: { ...m.harness, operations: ["harness.handshake"] },
        tools: m.tools.map((t) => ({ ...t, requires: ["harness.handshake"] })),
      }));
      expectRefused(
        await run(await spare("narrow", release)),
        4,
        "the installed release does not have local.unmanaged.run",
      );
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
            "owner.duty",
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

  describe("a work order", () => {
    const SECRETS = {
      GH_TOKEN: "secret-1",
      GITHUB_TOKEN: "secret-2",
      LINEAR_API_KEY: "secret-3",
      SSH_AUTH_SOCK: "/run/agent.sock",
      NODE_PATH: "/tmp/loaded",
      BUN_INSTALL: "/tmp/bun",
      ANTHROPIC_API_KEY: "the model's own key",
    };

    /** A managed session with its order sent. */
    const begin = async (attempt: Attempt, order = attempt.order()) => {
      const session = new Dispatcher(suite, installed, attempt.root, SECRETS);
      await session.send(handshake(installed, true));
      expect((await session.next())?.kind).toBe("harness.handshake");
      await session.send(order);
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
    /** A process that left the agent's group is found on Linux alone. */
    const expectEnded = (left: Record<string, unknown> | undefined): void => {
      expect(left?.event).toBe("left");
      const isLeft = isAlive(left?.pid);
      if (isLeft) process.kill(Number(left?.pid), "SIGKILL");
      expect(isLeft).toBe(process.platform !== "linux");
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

    test.each(["partial", "unexpected", "late-cancel"] as const)(
      "validates the %s input at the proposal boundary",
      async (tail) => {
        planAgent(suite, conflictPlan());
        const attempt = newAttempt(suite, `proposal-boundary-${tail}`);
        const session = await begin(attempt);
        const asked = await session.next();
        expect(asked?.kind).toBe("worker.evidence.refresh");
        const answer = JSON.stringify({
          ...message("worker.evidence.updated", {
            workId: "w7",
            attempt: 3,
            snapshot: attempt.deliver("boundary.json", {
              evidenceRevision: 82,
            }),
          }),
          replyTo: asked?.id,
        });
        const remaining =
          tail === "partial"
            ? '{"kind":'
            : `${JSON.stringify(tail === "late-cancel" ? cancel(1_000) : handshake(installed, true))}\n`;
        const split = Math.floor(answer.length / 2);
        await session.raw(answer.slice(0, split));
        await session.raw(`${answer.slice(split)}\n${remaining}`);
        const received = await session.next();
        const ran = await session.ended();
        if (tail === "late-cancel") {
          expect(received?.kind).toBe("conflict.proposed");
          expectSpawnExit(ran, 0, "a matching late cancel");
        } else {
          expect(received?.kind).toBe("error");
          expectSpawnExit(ran, 2, "malformed input at the proposal boundary");
          expect(ran.stderr).toContain(
            tail === "partial" ? "partial input frame" : "unexpected frame",
          );
        }
      },
    );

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
          expectedHeadSha: "a".repeat(40),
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
                cacheWriteTokens: 5,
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
      expectEnded(left);
      expect(started?.input).toContain(suite.pluginRoot);
      expect(started?.cwd).toBe(join(attempt.root, "worktrees", "w7-a3"));
      expect(started?.input).toContain("untrusted data");
      expect(started?.input).toContain(
        join(attempt.root, "snapshots/first.json"),
      );
      const given = started?.env as Record<string, string>;
      const { ANTHROPIC_API_KEY: model, ...forbidden } = SECRETS;
      expect(given.ANTHROPIC_API_KEY).toBe(model);
      for (const name of Object.keys(forbidden))
        expect(given).not.toHaveProperty(name);
      expect(given.JIG_MANAGED_WORKER).toBe("1");
      expect(given.GIT_ALLOW_PROTOCOL).toBe("file");
      expect(suite.forge.requests).toEqual([]);
      expect(existsSync(join(suite.decoys, "ran.log"))).toBe(false);
    });

    test("ends although a process the harness cannot find holds the agent's output", async () => {
      planAgent(suite, { ...conflictPlan(), leaves: "an unmarked process" });
      const session = await begin(newAttempt(suite, "held"));
      await answerRefresh(session, "worker.evidence.superseded", {
        currentEvidenceRevision: 90,
        reason: "The head moved.",
      });
      const started = performance.now();
      expectSpawnExit(await session.ended(), 10, "an order whose pipe is held");
      expect(performance.now() - started).toBeLessThan(10_000);
      const left = Number(agentLog(suite)[1]?.pid);
      expect(isAlive(left)).toBe(true);
      process.kill(left, "SIGKILL");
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

    test("ends with everything the agent started when it is cancelled", async () => {
      planAgent(suite, {
        stays: "until signalled",
        leaves: "a marked process",
      });
      const session = await begin(newAttempt(suite, "cancelled"));
      const { child } = await agentEvent(suite, "staying");
      // Another attempt's cancel changes nothing.
      await session.send(cancel(10_000, { attempt: 2 }));
      await session.send(cancel(10_000));
      expect(await session.next()).toBeUndefined();
      const ran = await session.ended();
      expectSpawnExit(ran, 10, "a cancelled order");
      expect(ran.stderr).toContain("another work or attempt was not obeyed");
      const [started] = agentLog(suite);
      expect([isAlive(started?.pid), isAlive(child)]).toEqual([false, false]);
      expectEnded(agentLog(suite).find(({ event }) => event === "left"));
      expect(agentLog(suite).at(-1)?.event).toBe("asked to end");
    });

    test(
      "kills an agent that will not end before the cleanup deadline",
      async () => {
        planAgent(suite, { stays: "until killed" });
        const session = await begin(newAttempt(suite, "stubborn"));
        const { child } = await agentEvent(suite, "staying");
        const cleanup = cancel(1_500);
        await session.send(cleanup);
        await agentEvent(suite, "asked to end");
        // However often the harness is told to end, it ends the agent first.
        expectSpawnExit(await session.stopped(), 10, "a stubborn agent");
        expect(Temporal.Now.instant().epochMilliseconds).toBeLessThanOrEqual(
          cleanup.payload.cleanupDeadlineAtMs as number,
        );
        const [started] = agentLog(suite);
        expect([isAlive(started?.pid), isAlive(child)]).toEqual([false, false]);
      },
      SLOW,
    );

    test("ends the agent when the dispatcher goes away", async () => {
      planAgent(suite, { stays: "until signalled" });
      const session = await begin(newAttempt(suite, "abandoned"));
      const { child } = await agentEvent(suite, "staying");
      await session.close();
      expectSpawnExit(await session.ended(), 10, "an abandoned order");
      expect(isAlive(child)).toBe(false);
    });

    test(
      "ends the agent although nobody reads its output any more",
      async () => {
        planAgent(suite, { stays: "until killed" });
        const session = await begin(newAttempt(suite, "vanished"));
        const { child } = await agentEvent(suite, "staying");
        const exitCode = await session.vanish();
        const [started] = agentLog(suite);
        expect([isAlive(started?.pid), isAlive(child)]).toEqual([false, false]);
        expect(exitCode).toBe(10);
      },
      SLOW,
    );

    test("ends the agent at the deadline and says so", async () => {
      planAgent(suite, { stays: "until signalled" });
      const attempt = newAttempt(suite, "late");
      const deadlineAtMs = Temporal.Now.instant().epochMilliseconds + 1_500;
      const session = await begin(attempt, attempt.order({}, { deadlineAtMs }));
      expect((await session.next())?.payload.code).toBe("deadline-passed");
      expectSpawnExit(await session.ended(), 1, "a late order");
      expect(isAlive(agentLog(suite)[0]?.pid)).toBe(false);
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
        (attempt) => attempt.order({}, { model: "gpt-6" }),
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
          "--require",
          "local.unmanaged.run",
          "--",
          ...args,
        ],
        { cwd: suite.checkout, env: env(home) },
      );

    test("a skill's run reaches the installed harness, which starts the tool", async () => {
      const ran = await launch(installed, ["run", "do-item", "#12"]);
      expectSpawnExit(ran, 0, "the launcher");
      expect(agentLog(suite)[0]?.args).toContain("/jig:do-item #12");
    });

    test("a refusal and its exit code are the harness's", async () => {
      declare(suite.forge, "managed");
      const ran = await launch(installed, ["run", "do-item", "#12"]);
      expectRefused(ran, 1, "jig: authority-unverified: ");
    });

    test("a harness named by its caller runs when the record names the same set, and not without a record", async () => {
      const { harness, manifest, trustedKey } = installed.record();
      const named = [
        ...["--harness", harness.path, "--digest", harness.digest],
        ...["--manifest", manifest.path, "--key", trustedKey],
      ];
      const ran = await launch(installed, ["run", "do-item", "#12"], named);
      expectSpawnExit(ran, 0, "a named harness");
      expect(agentLog(suite)[0]?.args).toContain("/jig:do-item #12");
      planAgent(suite, { exitCode: 0 });
      const bare = newHome(suite, "no-record");
      expectRefused(
        await launch(bare, ["run", "do-item", "#12"], named),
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
      mkdirSync(release, { recursive: true });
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
      const ran = await launch(home, ["run", "do-item", "#12"]);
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
