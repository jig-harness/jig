// Scope: what a client update may never cost: the way back when it is killed
// at the switch, a person's rollback at the next scheduled run, a newer client
// for an older one, a sign-in in the record of a refusal, the installed `jig`
// command, and anything at all on a host whose clients Jig does not manage.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  attemptsDir,
  readAttempt,
} from "../../../packages/harness/src/attempts.ts";
import { checkCandidate } from "../../../packages/harness/src/clients/check.ts";
import { initSmokeRepo } from "../../../packages/harness/src/clients/check-sandbox.ts";
import {
  readClientState,
  switchInstallationTool,
} from "../../../packages/harness/src/clients/state.ts";
import {
  attemptsLogPath,
  pinsDir,
} from "../../../packages/harness/src/clients/types.ts";
import {
  readClientReport,
  rollbackClient,
  updateClients,
} from "../../../packages/harness/src/clients/update.ts";
import { readRecord } from "../../../packages/harness/src/installed.ts";
import { exclusiveInstallLock } from "../../../packages/harness/src/shared/gc-lock.ts";
import {
  type ClientTestFixture,
  makeFakeAgy,
  sha256Hex,
  startClientTestFixture,
} from "./clients-test-fixture.ts";
import { skipsIsolation } from "./isolated-host.ts";
import { Dispatcher, handshake, message, newAttempt } from "./session.ts";
import { homeEnv, installInto, runProgram } from "./suite.ts";

/** A Claude Code of the person's own that proposes one small patch. */
const OWN_CLAUDE = `#!/bin/sh
OUT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --add-dir) OUT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf 'diff --git a/a b/a\\nnew file mode 100644\\n--- /dev/null\\n+++ b/a\\n@@ -0,0 +1 @@\\n+x\\n' > "$OUT/patch.diff"
echo '{"schema":"jig-worker-result/v1","summary":"ran","checksPassed":true,"artifacts":[{"artifactId":"p1","kind":"patch","relativePath":"patch.diff"}]}' > "$OUT/jig-result.json"
echo '{"type":"result","usage":{"input_tokens":1,"output_tokens":1}}'
`;

describe.skipIf(skipsIsolation("client-way-back"))(
  "what an agent client update keeps",
  () => {
    let fx: ClientTestFixture;

    beforeAll(async () => {
      fx = await startClientTestFixture("jig-clients-back-");
    }, 60_000);
    afterAll(() => fx?.stop());

    /** A host whose Antigravity 1.6.0 is a program of the person's own. */
    async function host(name: string) {
      fx.routes.clear();
      const installed = await installInto(fx.suite, name, fx.suite.release, {
        tools: ["claude-code", "codex"],
      });
      expectSpawnExit(installed.ran, 0, "jig install");
      const record = installed.record();
      const [first] = record.tools;
      if (first === undefined) throw new Error("expected a tool");
      const own = join(fx.scratch, `${name}-bin`, "agy");
      mkdirSync(join(own, ".."), { recursive: true });
      writeFileSync(own, makeFakeAgy("1.6.0"), { mode: 0o555 });
      const tool = {
        id: "antigravity",
        pluginRoot: first.pluginRoot,
        program: own,
        programDigest: `sha256:${sha256Hex(readFileSync(own))}`,
      };
      writeFileSync(
        installed.recordFile,
        `${JSON.stringify({ ...record, tools: [...record.tools, tool] }, null, 2)}\n`,
        { mode: 0o600 },
      );
      const home = join(installed.home, ".jig");
      const place = {
        recordPath: installed.recordFile,
        caller: { cwd: process.cwd(), uid: process.getuid?.() },
        running: { platform: "linux-x64", executable: record.harness.path },
      };
      const installLockRoot = join(fx.scratch, `${name}-locks`);
      const update = (more: { force?: boolean } = {}) =>
        updateClients({
          home,
          place,
          tools: ["antigravity"],
          env: {
            ...process.env,
            JIG_ANTIGRAVITY_HOME: fx.agyProfile,
            JIG_ANTIGRAVITY_HOSTS: `127.0.0.1:${fx.mockModelPort}`,
          },
          allowLoopbackSource: true,
          sources: { antigravityBaseUrl: fx.publisherUrl },
          installLockRoot,
          ...more,
        });
      const report = () => {
        const read = readClientReport(home, place);
        if (!read.ok) throw new Error(read.reason);
        const agy = read.value.tools.find(({ tool: id }) => id === tool.id);
        if (agy === undefined) throw new Error("expected antigravity");
        return agy;
      };
      return { home, place, own, installLockRoot, update, report };
    }

    test("the first update, killed right after the switch, still knows the client it replaced", async () => {
      const at = await host("killed-host");
      fx.publishAgy("1.6.1");
      // Holding the install lock stops the run exactly before the switch.
      await exclusiveInstallLock(async () => {
        await at.update();
      }, at.installLockRoot);
      const state = readClientState(at.home);
      if (!state.ok) throw new Error(state.reason);
      const candidate = state.value.tools.antigravity?.kept.find(
        ({ version }) => version === "1.6.1",
      );
      if (candidate === undefined)
        throw new Error("the candidate was not recorded before the switch");
      // The switch itself, and then the end of the process.
      const switched = await switchInstallationTool(
        at.place,
        "antigravity",
        candidate,
        { installLockRoot: at.installLockRoot },
      );
      expect(switched.ok).toBe(true);

      expect(at.report().activeVersion).toBe("1.6.1");
      const back = await rollbackClient({ ...at, tool: "antigravity" });
      expect(back).toMatchObject({ ok: true, value: { program: at.own } });
    }, 60_000);

    test("a rollback stands at the next scheduled run, until a newer version or --force", async () => {
      const at = await host("rollback-host");
      fx.publishAgy("1.6.1");
      expect(await at.update()).toMatchObject({
        ok: true,
        value: { results: [{ status: "updated" }] },
      });
      const back = await rollbackClient({ ...at, tool: "antigravity" });
      expect(back.ok).toBe(true);

      expect(await at.update()).toMatchObject({
        ok: true,
        value: { results: [{ status: "skipped-refused", version: "1.6.1" }] },
      });
      expect(at.report().activeProgram).toBe(at.own);

      expect(await at.update({ force: true })).toMatchObject({
        ok: true,
        value: { results: [{ status: "updated", version: "1.6.1" }] },
      });
    }, 60_000);

    test("a rollback killed right after the switch stands too", async () => {
      const at = await host("killed-rollback-host");
      fx.publishAgy("1.6.1");
      expect((await at.update()).ok).toBe(true);
      const before = readClientState(at.home);
      const target = before.ok && before.value.tools.antigravity?.previous;
      if (!target) throw new Error("expected a client to go back to");
      // As above: the run stops at the switch, which is then made without it.
      await exclusiveInstallLock(async () => {
        await rollbackClient({ ...at, tool: "antigravity" });
      }, at.installLockRoot);
      const switched = await switchInstallationTool(
        at.place,
        "antigravity",
        target,
        { installLockRoot: at.installLockRoot },
      );
      expect(switched.ok).toBe(true);
      expect(await at.update()).toMatchObject({
        ok: true,
        value: { results: [{ status: "skipped-refused", version: "1.6.1" }] },
      });
      expect(at.report().activeProgram).toBe(at.own);
    }, 60_000);

    test("the installed jig command runs after a client was updated and after it was taken back", async () => {
      fx.routes.clear();
      const installed = await installInto(
        fx.suite,
        "command-host",
        fx.suite.release,
        {
          tools: ["claude-code", "codex"],
          extra: ["--bun", realpathSync(process.execPath)],
        },
      );
      expectSpawnExit(installed.ran, 0, "jig install");
      const verify = async (when: string) =>
        expectSpawnExit(
          await runProgram(
            "/bin/sh",
            [join(installed.home, ".local", "bin", "jig"), "verify"],
            { cwd: fx.suite.checkout, env: homeEnv(fx.suite, installed.home) },
          ),
          0,
          `jig verify ${when}`,
        );
      await verify("after the install");

      const home = join(installed.home, ".jig");
      const place = {
        recordPath: installed.recordFile,
        caller: { cwd: process.cwd(), uid: process.getuid?.() },
        running: {
          platform: "linux-x64",
          executable: installed.record().harness.path,
        },
      };
      const installLockRoot = join(fx.scratch, "command-host-locks");
      fx.publishCodex("0.190.0");
      expect(
        await updateClients({
          home,
          place,
          tools: ["codex"],
          env: {
            ...process.env,
            CODEX_HOME: fx.codexHome,
            JIG_CODEX_URL: `http://127.0.0.1:${fx.mockModelPort}/codex`,
          },
          allowLoopbackSource: true,
          sources: { codexApiBaseUrl: fx.publisherUrl },
          installLockRoot,
        }),
      ).toMatchObject({
        ok: true,
        value: { results: [{ status: "updated", version: "0.190.0" }] },
      });
      const codex = () =>
        installed.record().tools.find(({ id }) => id === "codex");
      expect(codex()?.clientVersion).toBe("0.190.0");
      await verify("after the update");

      const back = await rollbackClient({
        home,
        place,
        tool: "codex",
        installLockRoot,
      });
      expect(back.ok).toBe(true);
      expect(codex()?.clientVersion).toBeDefined();
      await verify("after the way back");
    }, 60_000);

    test("the check's own repository starts no maintenance behind the check's back", () => {
      const scratch = join(fx.scratch, "smoke-repo");
      mkdirSync(scratch);
      const repo = initSmokeRepo(scratch);
      if (!repo.ok) throw new Error(repo.reason);
      expect(readFileSync(join(repo.value, ".git", "config"), "utf8")).toMatch(
        /\[maintenance\]\s+auto = false/,
      );
    });

    test("a publisher that offers an older version changes nothing", async () => {
      const at = await host("downgrade-host");
      fx.publishAgy("1.6.10");
      expect((await at.update()).ok).toBe(true);
      fx.publishAgy("1.6.9");
      expect(await at.update()).toMatchObject({
        ok: true,
        value: { results: [{ status: "refused", check: "verify" }] },
      });
      expect(at.report()).toMatchObject({
        activeVersion: "1.6.10",
        keptVersions: expect.not.arrayContaining(["1.6.9"]),
      });
    }, 60_000);

    test("a refusal never holds the sign-in that the client printed", async () => {
      const at = await host("secret-host");
      const claude = join(fx.scratch, "leaky-claude");
      writeFileSync(
        claude,
        '#!/bin/sh\necho "cannot use $CLAUDE_CODE_OAUTH_TOKEN" >&2\nexit 1\n',
      );
      chmodSync(claude, 0o755);
      const token = "sk-ant-oat01-a-made-up-token-of-the-owner";
      const read = readRecord(at.place.recordPath, at.place.caller);
      if (!read.ok) throw new Error(read.reason);
      const record = read.value;
      const [first] = record.tools;
      if (first === undefined) throw new Error("expected a tool");
      const outcome = await checkCandidate({
        tool: "claude-code",
        version: "2.1.400",
        program: claude,
        pluginRoot: first.pluginRoot,
        harnessPath: record.harness.path,
        forges: record.forges,
        env: { CLAUDE_CODE_OAUTH_TOKEN: token },
      });
      expect(outcome).toMatchObject({ ok: false, check: "sign-in" });
      expect(JSON.stringify(outcome)).toContain("cannot use [redacted");
      expect(JSON.stringify(outcome)).not.toContain(token.slice(0, 20));
    }, 60_000);

    test("the timer's run works in the home directory, where a scheduler starts it", async () => {
      const installed = await installInto(
        fx.suite,
        "timer-host",
        fx.suite.release,
        { tools: ["claude-code", "codex"] },
      );
      expectSpawnExit(installed.ran, 0, "jig install");
      // No installed tool is named, so the run asks no publisher.
      const ran = await runProgram(
        installed.record().harness.path,
        ["clients", "update", "--scheduled", "--tool", "opencode"],
        {
          cwd: installed.home,
          env: {
            ...homeEnv(fx.suite, installed.home),
            JIG_HOME: join(installed.home, ".jig"),
          },
        },
      );
      expect(`${ran.stdout}${ran.stderr}`).toContain("skipped-uninstalled");
      expectSpawnExit(ran, 0, "the scheduled update");
    }, 60_000);

    test("an order on a host without managed clients leaves no trace of them", async () => {
      const installed = await installInto(
        fx.suite,
        "plain-host",
        fx.suite.release,
        { tools: ["claude-code", "codex"] },
      );
      expectSpawnExit(installed.ran, 0, "jig install");
      const claude = join(fx.scratch, "own-claude");
      writeFileSync(claude, OWN_CLAUDE, { mode: 0o755 });
      const record = installed.record();
      const tools = record.tools.map((tool) =>
        tool.id === "claude-code"
          ? {
              ...tool,
              program: claude,
              programDigest: `sha256:${sha256Hex(OWN_CLAUDE)}`,
            }
          : tool,
      );
      writeFileSync(
        installed.recordFile,
        `${JSON.stringify({ ...record, tools }, null, 2)}\n`,
        { mode: 0o600 },
      );
      const home = join(installed.home, ".jig");
      // A clients folder that cannot be used must not cost an attempt either.
      mkdirSync(join(home, "harness", "clients"), { recursive: true });
      writeFileSync(pinsDir(home), "not a folder");
      const attempt = newAttempt(fx.suite, "plain-1");
      const session = new Dispatcher(fx.suite, installed, attempt.root, {
        ANTHROPIC_API_KEY: "test-key",
      });
      await session.send(handshake(installed, true));
      expect((await session.next())?.kind).toBe("harness.handshake");
      await session.send(
        attempt.order(
          { workId: "w7", attempt: 1 },
          { model: "claude-sonnet-4-6" },
        ),
      );
      const refresh = await session.next();
      expect(refresh?.kind).toBe("worker.evidence.refresh");
      const [name] = readdirSync(attemptsDir(installed.recordFile));
      const kept = readAttempt(
        join(attemptsDir(installed.recordFile), name ?? "none"),
      );
      expect(kept.ok && Object.keys(kept.value ?? {})).not.toContain(
        "programDigest",
      );
      expect(existsSync(attemptsLogPath(home))).toBe(false);
      await session.send({
        ...message("worker.evidence.updated", {
          workId: "w7",
          attempt: 1,
          snapshot: attempt.deliver("refreshed.json"),
        }),
        replyTo: refresh?.id,
      });
      expect((await session.next())?.kind).toBe("conflict.proposed");
      await session.ended();
    }, 60_000);
  },
);
