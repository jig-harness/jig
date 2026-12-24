// Scope: end-to-end client update lifecycle, attempt-boundary switching,
// one-command rollback, retention pruning, client-version attempt recording,
// SIGKILL crash safety at every step, and host systemd timer unit generation.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  attemptsDir,
  recordAttempt,
} from "../../../packages/harness/src/attempts.ts";
import { directoryDigest } from "../../../packages/harness/src/clients/check-sandbox.ts";
import { readCheckResults } from "../../../packages/harness/src/clients/results.ts";
import {
  readAttemptClientVersions,
  readClientState,
  writeClientState,
} from "../../../packages/harness/src/clients/state.ts";
import { clientsJobSpec } from "../../../packages/harness/src/clients/timer.ts";
import {
  checkResultsPath,
  MS_PER_DAY,
  statePath,
  toolVersionsDir,
} from "../../../packages/harness/src/clients/types.ts";
import {
  pruneClientVersions,
  readClientReport,
  rollbackClient,
  updateClients,
} from "../../../packages/harness/src/clients/update.ts";
import { jobFiles } from "../../../packages/harness/src/gc/scheduler/scheduler.ts";
import { readRecord } from "../../../packages/harness/src/installed.ts";
import { newMark } from "../../../packages/harness/src/marked.ts";
import { recordPath } from "../../../packages/harness/src/record.ts";
import { now } from "../../../packages/harness/src/time.ts";
import {
  type ClientTestFixture,
  makeFakeAgy,
  sha256Hex,
  startClientTestFixture,
} from "./clients-test-fixture.ts";
import { skipsIsolation } from "./isolated-host.ts";
import { Dispatcher, handshake, message, newAttempt } from "./session.ts";
import { homeEnv, installInto, runProgram } from "./suite.ts";

const waitForPublishedMarker = async (
  path: string,
  deadline: number,
  onEmpty: () => void,
): Promise<string> => {
  while (now() < deadline) {
    if (existsSync(path)) {
      const published = readFileSync(path, "utf8").trim();
      if (published !== "") return published;
      onEmpty();
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return "";
};

describe.skipIf(
  skipsOnWindows("file-system", "host units and client folders are POSIX"),
)("client update lifecycle, rollback, pruning and host units", () => {
  let scratch: string;

  beforeAll(() => {
    scratch = realpathSync.native(
      mkdtempSync(join(tmpdir(), "jig-clients-lifecycle-")),
    );
  });

  afterAll(() => {
    if (scratch !== undefined)
      rmSync(scratch, { recursive: true, force: true });
  });

  test("clientsJobSpec generates valid systemd service and timer units", () => {
    const spec = clientsJobSpec({
      home: join(scratch, "unit-home"),
      hour: 3,
      pruneDays: 21,
    });
    const files = jobFiles("systemd", {
      command: ["/opt/jig/harness/jig", ...spec.args],
      env: { JIG_HOME: join(scratch, "unit-home") },
      spec,
    });
    expect(Object.keys(files).sort()).toEqual([
      "jig-clients.service",
      "jig-clients.timer",
    ]);
    expect(files["jig-clients.service"]).toContain("clients");
    expect(files["jig-clients.service"]).toContain("update");
    expect(files["jig-clients.service"]).toContain("--scheduled");
    expect(files["jig-clients.service"]).toContain("--prune-days");
    expect(files["jig-clients.service"]).toContain("21");
    expect(files["jig-clients.timer"]).toContain("OnCalendar=*-*-* 03:00:00");
    expect(files["jig-clients.timer"]).toContain("Persistent=true");
  });

  test("start marker wait ignores an empty marker until its version is published", async () => {
    const dir = realpathSync.native(
      mkdtempSync(join(tmpdir(), "jig-published-marker-")),
    );
    try {
      const marker = join(dir, "started.flag");
      writeFileSync(marker, "");
      const wait = waitForPublishedMarker(marker, now() + 5_000, () => {
        writeFileSync(marker, "2.1.100\n");
      });
      await expect(wait).resolves.toBe("2.1.100");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(skipsIsolation("client-lifecycle"))(
  "end-to-end client updates, attempt-boundary switch, rollback, prune and crash recovery",
  () => {
    let fx: ClientTestFixture;

    beforeAll(async () => {
      fx = await startClientTestFixture("jig-clients-e2e-");
    }, 60_000);

    afterAll(() => {
      fx?.stop();
    });

    test("updates into new versioned folder, leaves old byte-identical, skips refused version until newer or --force, rolls back in one command, and prunes safely", async () => {
      fx.routes.clear();
      const installed = await installInto(
        fx.suite,
        "lifecycle-host",
        fx.suite.release,
        {
          tools: ["claude-code", "codex"],
        },
      );
      expectSpawnExit(installed.ran, 0, "jig install");
      const home = installed.home;
      const recPath = recordPath(home);

      // Seed antigravity tool entry on v1.6.0 in installation.json + versioned dir
      const v160Dir = join(toolVersionsDir(home, "antigravity"), "1.6.0");
      mkdirSync(v160Dir, { recursive: true, mode: 0o755 });
      const v160Bin = join(v160Dir, "agy");
      writeFileSync(v160Bin, makeFakeAgy("1.6.0"), { mode: 0o555 });
      const v160DigestBefore = directoryDigest(v160Dir);
      const rec = installed.record();
      const firstTool = rec.tools[0];
      if (!firstTool) throw new Error("expected tool");
      const v160BinDigest = `sha256:${sha256Hex(readFileSync(v160Bin))}`;
      const patchedRec = {
        ...rec,
        tools: [
          ...rec.tools,
          {
            id: "antigravity",
            pluginRoot: firstTool.pluginRoot,
            program: v160Bin,
            programDigest: v160BinDigest,
            clientVersion: "1.6.0",
          },
        ],
      };
      writeFileSync(recPath, `${JSON.stringify(patchedRec, null, 2)}\n`, {
        mode: 0o600,
      });

      const env = {
        ...process.env,
        JIG_ANTIGRAVITY_HOME: fx.agyProfile,
        JIG_ANTIGRAVITY_HOSTS: `127.0.0.1:${fx.mockModelPort}`,
      };
      const place = {
        recordPath: recPath,
        caller: { cwd: process.cwd(), uid: process.getuid?.() },
        running: { platform: "linux-x64", executable: rec.harness.path },
      };
      const installLockRoot = join(fx.scratch, "install-locks-lifecycle");

      // 1. Update from 1.6.0 -> 1.6.1
      fx.publishAgy("1.6.1", "ok");
      const up1 = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(up1.ok).toBe(true);
      if (!up1.ok) return;
      expect(up1.value.results[0]?.status).toBe("updated");
      expect(up1.value.results[0]?.version).toBe("1.6.1");
      // Old folder 1.6.0 stays byte-identical!
      expect(directoryDigest(v160Dir)).toBe(v160DigestBefore);
      // installation.json now points to 1.6.1
      const recAfter1 = readRecord(recPath, place.caller);
      expect(recAfter1.ok).toBe(true);
      if (!recAfter1.ok) return;
      const agyAfter1 = recAfter1.value.tools.find(
        (t) => t.id === "antigravity",
      );
      expect(agyAfter1?.clientVersion).toBe("1.6.1");
      expect(agyAfter1?.program).toContain("/1.6.1/agy");
      // The switch went through a passing result bound to the exact artifact.
      const agyResults = () =>
        readCheckResults(home).filter((r) => r.tool === "antigravity");
      expect(agyResults().at(-1)).toMatchObject({
        version: "1.6.1",
        outcome: "pass",
        programDigest: agyAfter1?.programDigest,
        target: "linux-x64",
      });

      // 2. Failing candidate 1.6.2 (settings refusal): stays on 1.6.1, records refusal, skips retry until newer or --force
      const v161Dir = join(toolVersionsDir(home, "antigravity"), "1.6.1");
      const v161Digest = directoryDigest(v161Dir);
      fx.publishAgy("1.6.2", "bad-settings");
      const upBad = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(upBad.ok).toBe(true);
      if (!upBad.ok) return;
      expect(upBad.value.results[0]?.status).toBe("refused");
      expect(upBad.value.results[0]?.check).toBe("settings");
      expect(directoryDigest(v161Dir)).toBe(v161Digest);
      expect(agyResults().at(-1)).toMatchObject({
        version: "1.6.2",
        outcome: "fail",
        failedCheck: "settings",
      });

      const report = readClientReport(home, place);
      expect(report.ok).toBe(true);
      if (report.ok) {
        const agyRep = report.value.tools.find((t) => t.tool === "antigravity");
        expect(agyRep?.activeVersion).toBe("1.6.1");
        expect(agyRep?.rollbackVersion).toBe("1.6.0");
        expect(agyRep?.refused?.version).toBe("1.6.2");
        expect(agyRep?.refused?.check).toBe("settings");
      }

      // Second timer run skips 1.6.2 without retrying
      const upSkip = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(upSkip.ok).toBe(true);
      if (upSkip.ok)
        expect(upSkip.value.results[0]?.status).toBe("skipped-refused");

      // 3a. A passing candidate without a recorded result is not adopted:
      // 1.6.1 stays in use, nothing is refused, and the next run tries again.
      fx.publishAgy("1.6.3", "ok");
      const resultsLog = checkResultsPath(home);
      const savedLog = readFileSync(resultsLog);
      rmSync(resultsLog);
      mkdirSync(resultsLog);
      const upHeld = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(upHeld.ok).toBe(true);
      if (upHeld.ok) {
        expect(upHeld.value.results[0]?.status).toBe("refused");
        expect(upHeld.value.results[0]?.check).toBe("result");
      }
      const recHeld = readRecord(recPath, place.caller);
      expect(
        recHeld.ok &&
          recHeld.value.tools.find((t) => t.id === "antigravity")
            ?.clientVersion,
      ).toBe("1.6.1");
      const heldReport = readClientReport(home, place);
      expect(
        heldReport.ok &&
          heldReport.value.tools.find((t) => t.tool === "antigravity")?.refused
            ?.version,
      ).toBe("1.6.2");
      rmSync(resultsLog, { recursive: true });
      writeFileSync(resultsLog, savedLog, { mode: 0o600 });

      // 3. Newer passing candidate 1.6.3 succeeds and supersedes 1.6.1 (previous = 1.6.1; kept has 1.6.0, 1.6.1, 1.6.3)
      const up3 = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(up3.ok).toBe(true);
      if (up3.ok) expect(up3.value.results[0]?.status).toBe("updated");

      // 4. Prune after N days:
      // Active = 1.6.3, Rollback = 1.6.1, Old unused = 1.6.0.
      // First simulate an active attempt record holding 1.6.0 -> must NOT prune 1.6.0!
      const attDir = attemptsDir(recPath);
      const mark = newMark();
      const attFile = join(attDir, `${mark.JIG_WORKER_ATTEMPT}.json`);
      const attRec = recordAttempt(
        attFile,
        mark,
        { workId: "w-in-flight", attempt: 1 },
        { tool: "antigravity", version: "1.6.0", programDigest: v160BinDigest },
      );
      expect(attRec.ok).toBe(true);
      const futureMs = now() + 30 * MS_PER_DAY;
      const pruneWithAttempt = await pruneClientVersions(home, place, {
        pruneDays: 14,
        nowMs: futureMs,
        installLockRoot,
      });
      expect(pruneWithAttempt.ok).toBe(true);
      expect(existsSync(v160Dir)).toBe(true);

      // Remove active attempt -> now 1.6.0 is older than 14 days and neither active nor rollback -> PRUNED!
      // While 1.6.3 (active) and 1.6.1 (rollback) MUST STAY!
      rmSync(attFile, { force: true });
      const pruneAfter = await pruneClientVersions(home, place, {
        pruneDays: 14,
        nowMs: futureMs,
        installLockRoot,
      });
      expect(pruneAfter.ok).toBe(true);
      expect(existsSync(v160Dir)).toBe(false);
      expect(existsSync(v161Dir)).toBe(true);
      expect(
        existsSync(join(toolVersionsDir(home, "antigravity"), "1.6.3")),
      ).toBe(true);

      // 5. One-command rollback: 1.6.3 -> 1.6.1
      const rolled = await rollbackClient({
        home,
        place,
        tool: "antigravity",
        installLockRoot,
      });
      expect(rolled.ok).toBe(true);
      if (!rolled.ok) return;
      expect(rolled.value.version).toBe("1.6.1");
      const recAfterRollback = readRecord(recPath, place.caller);
      expect(recAfterRollback.ok).toBe(true);
      if (recAfterRollback.ok) {
        const agy = recAfterRollback.value.tools.find(
          (t) => t.id === "antigravity",
        );
        expect(agy?.clientVersion).toBe("1.6.1");
      }
      // Attempt client versions log reader works cleanly
      const logged = readAttemptClientVersions(home);
      expect(Array.isArray(logged)).toBe(true);
    }, 60_000);

    test("SIGKILL during download or check leaves active client byte-identical and next run recovers", async () => {
      fx.routes.clear();
      const installed = await installInto(
        fx.suite,
        "kill-host",
        fx.suite.release,
        {
          tools: ["claude-code", "codex"],
        },
      );
      expectSpawnExit(installed.ran, 0, "jig install");
      const home = join(installed.home, ".jig");
      const recPath = installed.recordFile;
      const rec = installed.record();
      const firstTool = rec.tools[0];
      if (!firstTool) throw new Error("expected tool");

      const v160Dir = join(toolVersionsDir(home, "antigravity"), "1.6.0");
      mkdirSync(v160Dir, { recursive: true, mode: 0o755 });
      const v160Bin = join(v160Dir, "agy");
      writeFileSync(v160Bin, makeFakeAgy("1.6.0"), { mode: 0o555 });
      const v160DigestBefore = directoryDigest(v160Dir);
      const v160BinDigest = `sha256:${sha256Hex(readFileSync(v160Bin))}`;
      const patchedRec = {
        ...rec,
        tools: [
          ...rec.tools,
          {
            id: "antigravity",
            pluginRoot: firstTool.pluginRoot,
            program: v160Bin,
            programDigest: v160BinDigest,
            clientVersion: "1.6.0",
          },
        ],
      };
      writeFileSync(recPath, `${JSON.stringify(patchedRec, null, 2)}\n`, {
        mode: 0o600,
      });
      const recBytesBefore = readFileSync(recPath, "utf8");

      // Stall mid-download, then SIGKILL the updater child process
      let downloadStarted!: () => void;
      const dlStartedP = new Promise<void>((r) => {
        downloadStarted = r;
      });
      fx.routes.set("/manifests/linux_amd64.json", (_req, res) =>
        res.end(
          JSON.stringify({
            version: "1.6.5",
            url: `${fx.publisherUrl}/agy/stall.tar.gz`,
            sha512: "a".repeat(128),
          }),
        ),
      );
      fx.routes.set("/agy/stall.tar.gz", (_req, res) => {
        res.writeHead(200, { "content-length": "100000" });
        res.write("partial-bytes");
        downloadStarted();
      });

      const killLockRoot = join(fx.scratch, "install-locks-kill");
      const killChild = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `import { updateClients } from "${join(process.cwd(), "packages/harness/src/clients/update.ts")}";
           await updateClients({
             home: ${JSON.stringify(home)},
             place: {
               recordPath: ${JSON.stringify(recPath)},
               caller: { cwd: process.cwd(), uid: process.getuid?.() },
               running: { platform: "linux-x64", executable: ${JSON.stringify(rec.harness.path)} },
             },
             tools: ["antigravity"],
             env: {
               ...process.env,
               JIG_ANTIGRAVITY_HOME: ${JSON.stringify(fx.agyProfile)},
               JIG_ANTIGRAVITY_HOSTS: "127.0.0.1:${fx.mockModelPort}",
             },
             allowLoopbackSource: true,
             sources: { antigravityBaseUrl: ${JSON.stringify(fx.publisherUrl)} },
             installLockRoot: ${JSON.stringify(killLockRoot)},
           });`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      await dlStartedP;
      killChild.kill("SIGKILL");
      await killChild.exited;

      // Active client and installation.json must be byte-identical
      expect(directoryDigest(v160Dir)).toBe(v160DigestBefore);
      expect(readFileSync(recPath, "utf8")).toBe(recBytesBefore);

      // Next run recovers cleanly and updates to 1.6.6
      fx.publishAgy("1.6.6", "ok");
      const recovered = await updateClients({
        home,
        place: {
          recordPath: recPath,
          caller: { cwd: process.cwd(), uid: process.getuid?.() },
          running: { platform: "linux-x64", executable: rec.harness.path },
        },
        tools: ["antigravity"],
        env: {
          ...process.env,
          JIG_ANTIGRAVITY_HOME: fx.agyProfile,
          JIG_ANTIGRAVITY_HOSTS: `127.0.0.1:${fx.mockModelPort}`,
        },
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot: killLockRoot,
      });
      expect(recovered.ok).toBe(true);
      if (recovered.ok)
        expect(recovered.value.results[0]?.status).toBe("updated");
      expect(directoryDigest(v160Dir)).toBe(v160DigestBefore);
      expect(existsSync(statePath(home))).toBe(true);
      const state = readClientState(home);
      expect(state.ok).toBe(true);
      if (state.ok)
        expect(state.value.tools.antigravity?.active?.version).toBe("1.6.6");

      // SIGKILL during check step leaves active 1.6.6 byte-identical
      const v166Dir = join(toolVersionsDir(home, "antigravity"), "1.6.6");
      const v166Digest = directoryDigest(v166Dir);
      const recBeforeCheckKill = readFileSync(recPath, "utf8");
      fx.publishAgy("1.6.7", "stall");
      const v167Meta = join(
        toolVersionsDir(home, "antigravity"),
        "1.6.7",
        "metadata.json",
      );
      const checkKillChild = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `import { updateClients } from "${join(process.cwd(), "packages/harness/src/clients/update.ts")}";
           await updateClients({
             home: ${JSON.stringify(home)},
             place: {
               recordPath: ${JSON.stringify(recPath)},
               caller: { cwd: process.cwd(), uid: process.getuid?.() },
               running: { platform: "linux-x64", executable: ${JSON.stringify(rec.harness.path)} },
             },
             tools: ["antigravity"],
             env: {
               ...process.env,
               JIG_ANTIGRAVITY_HOME: ${JSON.stringify(fx.agyProfile)},
               JIG_ANTIGRAVITY_HOSTS: "127.0.0.1:${fx.mockModelPort}",
             },
             allowLoopbackSource: true,
             sources: { antigravityBaseUrl: ${JSON.stringify(fx.publisherUrl)} },
             installLockRoot: ${JSON.stringify(killLockRoot)},
           });`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      // Wait for fetch+verify to publish 1.6.7 and enter the check step (bounded deadline)
      const waitUntil = now() + 15_000;
      while (!existsSync(v167Meta) && now() < waitUntil)
        await new Promise((r) => setTimeout(r, 25));
      expect(existsSync(v167Meta)).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
      checkKillChild.kill("SIGKILL");
      await checkKillChild.exited;
      expect(directoryDigest(v166Dir)).toBe(v166Digest);
      expect(readFileSync(recPath, "utf8")).toBe(recBeforeCheckKill);

      // Crash between installation.json update and state.json update:
      // revert state.json to think 1.6.0 is active AND omit 1.6.6 from kept;
      // reconcile must preserve previous=1.6.0 for rollback and NEVER prune 1.6.6!
      const staleState = readClientState(home);
      if (staleState.ok && staleState.value.tools.antigravity?.previous) {
        const prev = staleState.value.tools.antigravity.previous;
        writeClientState(home, {
          ...staleState.value,
          tools: {
            ...staleState.value.tools,
            antigravity: {
              active: prev,
              kept: [prev],
            },
          },
        });
        const crashReport = readClientReport(home, {
          recordPath: recPath,
          caller: { cwd: process.cwd(), uid: process.getuid?.() },
          running: { platform: "linux-x64", executable: rec.harness.path },
        });
        expect(crashReport.ok).toBe(true);
        if (crashReport.ok) {
          const agyRep = crashReport.value.tools.find(
            (t) => t.tool === "antigravity",
          );
          expect(agyRep?.activeVersion).toBe("1.6.6");
          expect(agyRep?.rollbackVersion).toBe("1.6.0");
        }
        const prunedAfterCrash = await pruneClientVersions(
          home,
          {
            recordPath: recPath,
            caller: { cwd: process.cwd(), uid: process.getuid?.() },
            running: { platform: "linux-x64", executable: rec.harness.path },
          },
          {
            pruneDays: 0,
            nowMs: now() + 10 * MS_PER_DAY,
            installLockRoot: killLockRoot,
          },
        );
        expect(prunedAfterCrash.ok).toBe(true);
        expect(existsSync(v166Dir)).toBe(true);
      }

      // CLI smoke: `jig clients status --json`, `install-timer` preview, and managed-worker refusal
      const cleanEnv = {
        ...homeEnv(fx.suite, installed.home),
        JIG_HOME: home,
      };
      const statusRun = await runProgram(
        rec.harness.path,
        ["clients", "status", "--json"],
        { cwd: fx.scratch, env: cleanEnv },
      );
      expectSpawnExit(statusRun, 0, "jig clients status --json");
      const statusJson = JSON.parse(statusRun.stdout) as {
        tools: { tool: string; activeVersion?: string }[];
      };
      expect(
        statusJson.tools.find((t) => t.tool === "antigravity")?.activeVersion,
      ).toBe("1.6.6");

      const previewRun = await runProgram(
        rec.harness.path,
        ["clients", "install-timer", "--hour", "4"],
        { cwd: fx.scratch, env: cleanEnv },
      );
      expectSpawnExit(previewRun, 0, "jig clients install-timer preview");
      expect(previewRun.stdout).toContain("Preview only");

      const managedRefusal = await runProgram(
        rec.harness.path,
        ["clients", "status"],
        { cwd: fx.scratch, env: { ...cleanEnv, JIG_MANAGED_WORKER: "1" } },
      );
      expectSpawnExit(managedRefusal, 1, "managed worker refused");
      expect(managedRefusal.stderr).toContain("effect-forbidden");
    }, 60_000);

    test("switches between real jig stdio attempts: in-flight attempt keeps old version, next gets new, and both record clientVersion", async () => {
      fx.routes.clear();
      const installed = await installInto(
        fx.suite,
        "boundary-host",
        fx.suite.release,
        {
          tools: ["claude-code", "codex"],
        },
      );
      expectSpawnExit(installed.ran, 0, "jig install");
      const jigHomeDir = join(installed.home, ".jig");
      const recPath = installed.recordFile;
      const rec = installed.record();
      const claudeTool = rec.tools.find((t) => t.id === "claude-code");
      if (!claudeTool) throw new Error("expected claude-code tool");

      // Helper to build a fake claude binary that optionally pauses on a file gate
      const makeClaude = (
        version: string,
        startedGate?: string,
        releaseGate?: string,
      ) => `#!/bin/sh
if [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo '{"loggedIn":true}'; exit 0; fi
OUT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --add-dir) OUT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
${
  startedGate && releaseGate
    ? `if [ -n "$OUT" ]; then
  : > "$OUT/${startedGate}"
  # Publish only after the waiter has read the empty marker.
  i=0
  while [ ! -f "$OUT/${startedGate}.observed" ] && [ "$i" -lt 300 ]; do
    sleep 0.05
    i=$((i + 1))
  done
  if [ ! -f "$OUT/${startedGate}.observed" ]; then
    echo "start marker was not observed" >&2
    exit 1
  fi
  echo "${version}" > "$OUT/${startedGate}"
  i=0
  while [ ! -f "$OUT/${releaseGate}" ] && [ "$i" -lt 200 ]; do
    sleep 0.05
    i=$((i + 1))
  done
fi`
    : ""
}
cat > "$OUT/patch.diff" <<'PATCH'
diff --git a/a b/a
new file mode 100644
--- /dev/null
+++ b/a
@@ -0,0 +1 @@
+${version}
PATCH
cat > "$OUT/jig-result.json" <<'EOF'
{
  "schema": "jig-worker-result/v1",
  "summary": "ran with client ${version}",
  "checksPassed": true,
  "artifacts": [
    { "artifactId": "p1", "kind": "patch", "relativePath": "patch.diff" }
  ]
}
EOF
echo '{"type":"result","usage":{"input_tokens":11,"output_tokens":7}}'
exit 0
`;

      // Seed v2.1.100 in versioned dir and point installation.json to it
      const v1Dir = join(toolVersionsDir(jigHomeDir, "claude-code"), "2.1.100");
      mkdirSync(v1Dir, { recursive: true, mode: 0o755 });
      const v1Bin = join(v1Dir, "claude");
      writeFileSync(
        v1Bin,
        makeClaude("2.1.100", "started.flag", "release.flag"),
        {
          mode: 0o555,
        },
      );
      const v1DirDigest = directoryDigest(v1Dir);
      const v1BinDigest = `sha256:${sha256Hex(readFileSync(v1Bin))}`;
      const seededRec = {
        ...rec,
        tools: rec.tools.map((t) =>
          t.id === "claude-code"
            ? {
                ...t,
                program: v1Bin,
                programDigest: v1BinDigest,
                clientVersion: "2.1.100",
              }
            : t,
        ),
      };
      writeFileSync(recPath, `${JSON.stringify(seededRec, null, 2)}\n`, {
        mode: 0o600,
      });

      // Prepare v2.1.200 in versioned dir and switch via switchInstallationTool while attempt #1 is in flight
      const v2Dir = join(toolVersionsDir(jigHomeDir, "claude-code"), "2.1.200");
      mkdirSync(v2Dir, { recursive: true, mode: 0o755 });
      const v2Bin = join(v2Dir, "claude");
      writeFileSync(v2Bin, makeClaude("2.1.200"), { mode: 0o555 });
      const v2BinDigest = `sha256:${sha256Hex(readFileSync(v2Bin))}`;

      const signInEnv = { ANTHROPIC_API_KEY: "test-key" };

      // Start Attempt #1 on v2.1.100
      const attempt1 = newAttempt(fx.suite, "boundary-1");
      const session1 = new Dispatcher(
        fx.suite,
        installed,
        attempt1.root,
        signInEnv,
      );
      await session1.send(handshake(installed, true));
      expect((await session1.next())?.kind).toBe("harness.handshake");
      await session1.send(
        attempt1.order(
          { workId: "w7", attempt: 1 },
          { model: "claude-sonnet-4-6" },
        ),
      );

      // Wait until Attempt #1's v2.1.100 agent is actively running
      const startedPath = join(attempt1.outputDir, "started.flag");
      const deadline = now() + 15_000;
      const startedVersion = await waitForPublishedMarker(
        startedPath,
        deadline,
        () => writeFileSync(`${startedPath}.observed`, ""),
      );
      expect(startedVersion).toBe("2.1.100");

      // Switch installation.json to v2.1.200 WHILE Attempt #1 is in flight
      const { switchInstallationTool } = await import(
        "../../../packages/harness/src/clients/state.ts"
      );
      const boundaryLockRoot = join(fx.scratch, "install-locks-boundary");
      const switched = await switchInstallationTool(
        {
          recordPath: recPath,
          caller: { cwd: process.cwd(), uid: process.getuid?.() },
          running: { platform: "linux-x64", executable: rec.harness.path },
        },
        "claude-code",
        { program: v2Bin, programDigest: v2BinDigest, version: "2.1.200" },
        { installLockRoot: boundaryLockRoot },
      );
      expect(switched.ok).toBe(true);
      // v2.1.100 folder stays byte-identical
      expect(directoryDigest(v1Dir)).toBe(v1DirDigest);

      // Release Attempt #1 and confirm it finishes on v2.1.100!
      writeFileSync(join(attempt1.outputDir, "release.flag"), "go\n");
      const refresh1 = await session1.next();
      expect(refresh1?.kind).toBe("worker.evidence.refresh");
      await session1.send({
        ...message("worker.evidence.updated", {
          workId: "w7",
          attempt: 1,
          snapshot: attempt1.deliver("refreshed1.json"),
        }),
        replyTo: refresh1?.id,
      });
      const reply1 = await session1.next();
      expect(reply1?.kind).toBe("conflict.proposed");
      expect(reply1?.payload.summary).toBe("ran with client 2.1.100");
      await session1.ended();

      // Prepare v2.1.300, handshake Session #2 while on v2.1.200, then switch to v2.1.300
      // BEFORE sending Attempt #2's order so session.ts must refresh at the attempt boundary
      const v3Dir = join(toolVersionsDir(jigHomeDir, "claude-code"), "2.1.300");
      mkdirSync(v3Dir, { recursive: true, mode: 0o755 });
      const v3Bin = join(v3Dir, "claude");
      writeFileSync(v3Bin, makeClaude("2.1.300"), { mode: 0o555 });
      const v3BinDigest = `sha256:${sha256Hex(readFileSync(v3Bin))}`;

      const attempt2 = newAttempt(fx.suite, "boundary-2");
      const session2 = new Dispatcher(
        fx.suite,
        installed,
        attempt2.root,
        signInEnv,
      );
      await session2.send(handshake(installed, true));
      expect((await session2.next())?.kind).toBe("harness.handshake");

      const switchedAfterHandshake = await switchInstallationTool(
        {
          recordPath: recPath,
          caller: { cwd: process.cwd(), uid: process.getuid?.() },
          running: { platform: "linux-x64", executable: rec.harness.path },
        },
        "claude-code",
        { program: v3Bin, programDigest: v3BinDigest, version: "2.1.300" },
        { installLockRoot: boundaryLockRoot },
      );
      expect(switchedAfterHandshake.ok).toBe(true);

      // Send Attempt #2 on the already-handshaked Session #2 -> must refresh and run v2.1.300!
      await session2.send(
        attempt2.order(
          { workId: "w7", attempt: 2 },
          { model: "claude-sonnet-4-6" },
        ),
      );
      const refresh2 = await session2.next();
      expect(refresh2?.kind).toBe("worker.evidence.refresh");
      await session2.send({
        ...message("worker.evidence.updated", {
          workId: "w7",
          attempt: 2,
          snapshot: attempt2.deliver("refreshed2.json"),
        }),
        replyTo: refresh2?.id,
      });
      const reply2 = await session2.next();
      expect(reply2?.kind).toBe("conflict.proposed");
      expect(reply2?.payload.summary).toBe("ran with client 2.1.300");
      await session2.ended();

      // Both attempts recorded their exact client version in clients/attempts.jsonl
      const versions = readAttemptClientVersions(jigHomeDir);
      expect(versions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            workId: "w7",
            attempt: 1,
            tool: "claude-code",
            clientVersion: "2.1.100",
          }),
          expect.objectContaining({
            workId: "w7",
            attempt: 2,
            tool: "claude-code",
            clientVersion: "2.1.300",
          }),
        ]),
      );
    }, 60_000);
  },
);
