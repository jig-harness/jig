// Scope: security and data-integrity hardening tests for managed agent client
// updates: preserving rollback for unmanaged initial binaries, refusing to
// prune unmanaged directories, failing closed when an attempt record is
// corrupt, persisting verification refusals, propagating post-switch state
// persistence errors with rollback, switching away from tampered active helper
// layouts, and coordinating switches with `exclusiveInstallLock`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { attemptsDir } from "../../../packages/harness/src/attempts.ts";
import {
  discardUnkeptCandidate,
  pinSessionClients,
  switchInstallationTool,
} from "../../../packages/harness/src/clients/state.ts";
import {
  CLIENT_METADATA_SCHEMA,
  METADATA_FILE,
  MS_PER_DAY,
  pinsDir,
  statePath,
  toolVersionsDir,
} from "../../../packages/harness/src/clients/types.ts";
import {
  pruneClientVersions,
  readClientReport,
  rollbackClient,
  updateClients,
} from "../../../packages/harness/src/clients/update.ts";
import {
  programDigest,
  readRecord,
} from "../../../packages/harness/src/installed.ts";
import { newMark } from "../../../packages/harness/src/marked.ts";
import { exclusiveInstallLock } from "../../../packages/harness/src/shared/gc-lock.ts";
import { now } from "../../../packages/harness/src/time.ts";
import {
  type ClientTestFixture,
  makeFakeAgy,
  sha256Hex,
  startClientTestFixture,
} from "./clients-test-fixture.ts";
import { skipsIsolation } from "./isolated-host.ts";
import { installInto } from "./suite.ts";

describe.skipIf(skipsIsolation("client-hardening"))(
  "client update hardening",
  () => {
    let fx: ClientTestFixture;

    beforeAll(async () => {
      fx = await startClientTestFixture("jig-clients-harden-");
    }, 60_000);

    afterAll(() => {
      fx?.stop();
    });

    test("preserves rollback for unmanaged initial binary, never prunes unmanaged dirs, refuses prune on corrupt attempt, persists verify refusal, rolls back on state write failure, repairs tampered active helpers, and locks switches", async () => {
      fx.routes.clear();
      const installed = await installInto(
        fx.suite,
        "harden-host",
        fx.suite.release,
        { tools: ["claude-code", "codex"] },
      );
      expectSpawnExit(installed.ran, 0, "jig install");
      const home = join(installed.home, ".jig");
      const recPath = installed.recordFile;
      const rec = installed.record();
      const firstTool = rec.tools[0];
      if (!firstTool) throw new Error("expected tool");

      const userBinDir = join(fx.scratch, "harden-user-bin");
      mkdirSync(userBinDir, { recursive: true, mode: 0o755 });
      const origBin = join(userBinDir, "agy");
      const siblingTool = join(userBinDir, "other-user-tool");
      writeFileSync(origBin, makeFakeAgy("1.6.0"), { mode: 0o555 });
      writeFileSync(siblingTool, "#!/bin/sh\necho keep-me\n", { mode: 0o755 });
      const origDigest = `sha256:${sha256Hex(readFileSync(origBin))}`;
      const seededRec = {
        ...rec,
        tools: [
          ...rec.tools,
          {
            id: "antigravity",
            pluginRoot: firstTool.pluginRoot,
            program: origBin,
            programDigest: origDigest,
          },
        ],
      };
      writeFileSync(recPath, `${JSON.stringify(seededRec, null, 2)}\n`, {
        mode: 0o600,
      });

      const env = {
        ...process.env,
        JIG_ANTIGRAVITY_HOME: fx.agyProfile,
        JIG_ANTIGRAVITY_HOSTS: `127.0.0.1:${fx.mockModelPort}`,
        CODEX_HOME: fx.codexHome,
        JIG_CODEX_URL: `http://127.0.0.1:${fx.mockModelPort}/codex`,
      };
      const place = {
        recordPath: recPath,
        caller: { cwd: process.cwd(), uid: process.getuid?.() },
        running: { platform: "linux-x64", executable: rec.harness.path },
      };
      const installLockRoot = join(fx.scratch, "install-locks");

      // 1. First update from unmanaged binary -> 1.6.1 preserves rollback to origBin
      fx.publishAgy("1.6.1");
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
      if (up1.ok)
        expect(up1.value.results).toMatchObject([{ status: "updated" }]);
      const rolled = await rollbackClient({
        home,
        place,
        tool: "antigravity",
        installLockRoot,
      });
      expect(rolled.ok).toBe(true);
      if (rolled.ok) expect(rolled.value.program).toBe(origBin);

      // Switch forward through 1.6.1 -> 1.6.2, then prune far in the future: userBinDir survives
      const up1Again = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        force: true,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(up1Again.ok).toBe(true);
      if (up1Again.ok)
        expect(up1Again.value.results).toMatchObject([{ status: "updated" }]);
      fx.publishAgy("1.6.2");
      const up2 = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(up2.ok).toBe(true);
      if (up2.ok)
        expect(up2.value.results).toMatchObject([{ status: "updated" }]);
      const prunedUnmanaged = await pruneClientVersions(home, place, {
        pruneDays: 1,
        nowMs: now() + 30 * MS_PER_DAY,
        installLockRoot,
      });
      expect(prunedUnmanaged.ok).toBe(true);
      expect(existsSync(userBinDir)).toBe(true);
      expect(existsSync(siblingTool)).toBe(true);

      // 2. Corrupt attempt record refuses pruning (fail closed)
      const attDir = attemptsDir(recPath);
      mkdirSync(attDir, { recursive: true, mode: 0o700 });
      const badMark = newMark();
      const corruptAttempt = join(attDir, `${badMark.JIG_WORKER_ATTEMPT}.json`);
      writeFileSync(corruptAttempt, "{not-valid-json", { mode: 0o600 });
      const pruneCorrupt = await pruneClientVersions(home, place, {
        pruneDays: 0,
        nowMs: now() + 30 * MS_PER_DAY,
        installLockRoot,
      });
      expect(pruneCorrupt.ok).toBe(false);
      rmSync(corruptAttempt, { force: true });

      // 3. Publisher verification failure records refusal in state.json & report
      fx.routes.set("/manifests/linux_amd64.json", (_req, res) =>
        res.end(
          JSON.stringify({
            version: "1.6.8",
            url: `${fx.publisherUrl}/agy/bad-hash.tar.gz`,
            sha512: "f".repeat(128),
          }),
        ),
      );
      fx.routes.set("/agy/bad-hash.tar.gz", (_req, res) =>
        res.end(Buffer.from("corrupted-payload")),
      );
      const badVerify = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(badVerify.ok).toBe(true);
      if (badVerify.ok) {
        expect(badVerify.value.results[0]?.status).toBe("refused");
        expect(badVerify.value.results[0]?.version).toBe("1.6.8");
      }
      const repAfterBad = readClientReport(home, place);
      expect(repAfterBad.ok).toBe(true);
      if (repAfterBad.ok) {
        const agyRep = repAfterBad.value.tools.find(
          (t) => t.tool === "antigravity",
        );
        expect(agyRep?.refused?.version).toBe("1.6.8");
        expect(agyRep?.refused?.check).toBe("verify");
      }

      // 4. Persistence failure when saving state.json AFTER readClientState & switch rolls back installation.json
      fx.publishAgy("1.6.9");
      const orig169 = fx.routes.get("/agy/1.6.9.tar.gz");
      fx.routes.set("/agy/1.6.9.tar.gz", (req, res) => {
        rmSync(statePath(home), { force: true });
        mkdirSync(statePath(home), { recursive: true, mode: 0o700 });
        orig169?.(req, res);
      });
      const failSave = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(failSave.ok).toBe(false);
      rmSync(statePath(home), { recursive: true, force: true });
      const recAfterFailSave = readRecord(recPath, place.caller);
      expect(recAfterFailSave.ok).toBe(true);
      if (recAfterFailSave.ok) {
        const agyAfterFail = recAfterFailSave.value.tools.find(
          (t) => t.id === "antigravity",
        );
        expect(agyAfterFail?.clientVersion).toBe("1.6.2");
      }

      // 5. Altered helper in active Codex directory is NOT treated as up-to-date: switches to clean suffixed dir
      fx.publishCodex("0.180.0");
      const upCodex = await updateClients({
        home,
        place,
        tools: ["codex"],
        env,
        allowLoopbackSource: true,
        sources: { codexApiBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(upCodex.ok).toBe(true);
      if (upCodex.ok)
        expect(upCodex.value.results).toMatchObject([{ status: "updated" }]);
      const canonicalHelper = join(
        toolVersionsDir(home, "codex"),
        "0.180.0",
        "bin",
        "codex-exec-server",
      );
      chmodSync(canonicalHelper, 0o755);
      writeFileSync(canonicalHelper, "#!/bin/sh\necho tampered\n", {
        mode: 0o555,
      });
      const repairCodex = await updateClients({
        home,
        place,
        tools: ["codex"],
        env,
        allowLoopbackSource: true,
        sources: { codexApiBaseUrl: fx.publisherUrl },
        installLockRoot,
      });
      expect(repairCodex.ok).toBe(true);
      if (repairCodex.ok)
        expect(repairCodex.value.results).toMatchObject([
          { status: "updated" },
        ]);
      const recAfterCodex = readRecord(recPath, place.caller);
      expect(recAfterCodex.ok).toBe(true);
      if (recAfterCodex.ok) {
        const codexTool = recAfterCodex.value.tools.find(
          (t) => t.id === "codex",
        );
        expect(codexTool?.program).not.toContain("/0.180.0/bin/codex");
        expect(
          readFileSync(
            join(codexTool?.program ?? "", "..", "codex-exec-server"),
            "utf8",
          ),
        ).toBe("#!/bin/sh\nexit 0\n");
      }
      // Rolling back to the tampered canonical directory must be refused by helper digest verification
      const rollbackTampered = await rollbackClient({
        home,
        place,
        tool: "codex",
        installLockRoot,
      });
      expect(rollbackTampered.ok).toBe(false);
      if (!rollbackTampered.ok)
        expect(rollbackTampered.code).toBe("authority-unverified");

      // 5b. Updating two tools in a single updateClients run refreshes expectedRevision between tools
      fx.publishAgy("1.6.10");
      fx.publishCodex("0.181.0");
      const multiUpdate = await updateClients({
        home,
        place,
        tools: ["antigravity", "codex"],
        env,
        allowLoopbackSource: true,
        sources: {
          antigravityBaseUrl: fx.publisherUrl,
          codexApiBaseUrl: fx.publisherUrl,
        },
        installLockRoot,
      });
      expect(multiUpdate.ok).toBe(true);
      if (multiUpdate.ok) {
        expect(multiUpdate.value.results).toMatchObject([
          { tool: "antigravity", status: "updated" },
          { tool: "codex", status: "updated" },
        ]);
      }

      // 6. Session pin protects a version from pruning before guardedAttempt runs, and fails closed if unwritable
      const recNow = readRecord(recPath, place.caller);
      expect(recNow.ok).toBe(true);
      if (recNow.ok) {
        const pinned = pinSessionClients(home, recNow.value.tools);
        expect(pinned.ok).toBe(true);
        if (pinned.ok) {
          try {
            const prunedPinned = await pruneClientVersions(home, place, {
              pruneDays: 0,
              nowMs: now() + 30 * MS_PER_DAY,
              installLockRoot,
            });
            expect(prunedPinned.ok).toBe(true);
          } finally {
            pinned.value();
          }
        }
        // Replacing pinsDir with a regular file forces pinSessionClients to fail closed
        rmSync(pinsDir(home), { recursive: true, force: true });
        writeFileSync(pinsDir(home), "not-a-dir", { mode: 0o600 });
        const failedPin = pinSessionClients(home, recNow.value.tools);
        expect(failedPin.ok).toBe(false);
        rmSync(pinsDir(home), { force: true });
      }

      // 7. Stale expectedRevision and concurrent exclusiveInstallLock both refuse switchInstallationTool cleanly
      const staleSwitch = await switchInstallationTool(
        place,
        "antigravity",
        {
          program: origBin,
          programDigest: origDigest,
          version: "1.6.0",
        },
        { expectedRevision: "stale-revision-id", installLockRoot },
      );
      expect(staleSwitch.ok).toBe(false);
      if (!staleSwitch.ok)
        expect(staleSwitch.code).toBe("dependency-unavailable");

      const lockRoot = join(fx.scratch, "install-lock-contention");
      await exclusiveInstallLock(async () => {
        const contended = await switchInstallationTool(
          place,
          "antigravity",
          {
            program: origBin,
            programDigest: origDigest,
            version: "1.6.0",
          },
          { installLockRoot: lockRoot },
        );
        expect(contended.ok).toBe(false);
        if (!contended.ok)
          expect(contended.code).toBe("dependency-unavailable");

        const contendedPrune = await pruneClientVersions(home, place, {
          pruneDays: 0,
          nowMs: now() + 30 * MS_PER_DAY,
          installLockRoot: lockRoot,
        });
        expect(contendedPrune.ok).toBe(false);
        if (!contendedPrune.ok)
          expect(contendedPrune.code).toBe("dependency-unavailable");

        // Contended install lock also defers discardUnkeptCandidate
        const deferredDir = join(toolVersionsDir(home, "antigravity"), "1.9.7");
        mkdirSync(deferredDir, { recursive: true });
        await discardUnkeptCandidate(
          home,
          place,
          "antigravity",
          deferredDir,
          undefined,
          [],
          lockRoot,
        );
        expect(existsSync(deferredDir)).toBe(true);
      }, lockRoot);

      // 8. discardUnkeptCandidate revalidates live installation.json and never removes a newly activated candidate
      const liveRec = readRecord(recPath, place.caller);
      expect(liveRec.ok).toBe(true);
      if (liveRec.ok) {
        const liveAgy = liveRec.value.tools.find((t) => t.id === "antigravity");
        expect(liveAgy).toBeDefined();
        if (liveAgy !== undefined) {
          const liveDir = join(liveAgy.program, "..");
          await discardUnkeptCandidate(
            home,
            place,
            "antigravity",
            liveDir,
            "/stale/previous-active",
            [],
            lockRoot,
          );
          expect(existsSync(liveAgy.program)).toBe(true);
        }
      }
      const unreferencedDir = join(
        toolVersionsDir(home, "antigravity"),
        "1.9.7",
      );
      // Missing metadata.json fails closed: never deletes an unverified directory
      await discardUnkeptCandidate(
        home,
        place,
        "antigravity",
        unreferencedDir,
        undefined,
        [],
        lockRoot,
      );
      expect(existsSync(unreferencedDir)).toBe(true);

      // Stale metadata.json (digest mismatch vs on-disk binary) also fails closed
      const unreferencedProgram = join(unreferencedDir, "agy");
      writeFileSync(unreferencedProgram, "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      const staleHex =
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      const staleDigest = `sha256:${staleHex}`;
      writeFileSync(
        join(unreferencedDir, METADATA_FILE),
        JSON.stringify({
          schema: CLIENT_METADATA_SCHEMA,
          tool: "antigravity",
          version: "1.9.7",
          dir: unreferencedDir,
          program: unreferencedProgram,
          programDigest: staleDigest,
          installedAtMs: now(),
          verification: {
            algorithm: "sha512",
            checksum: `${staleHex}${staleHex}`,
            source: "https://example.invalid/manifest",
            signatureVerified: false,
            signatureKind: "none",
          },
        }),
      );
      await discardUnkeptCandidate(
        home,
        place,
        "antigravity",
        unreferencedDir,
        undefined,
        [],
        lockRoot,
      );
      expect(existsSync(unreferencedDir)).toBe(true);

      // Write valid metadata.json matching on-disk binary + live session pin -> must NOT delete while pinned
      const computedDigest = programDigest(unreferencedProgram, "antigravity");
      expect(computedDigest.ok).toBe(true);
      const unreferencedDigest = computedDigest.ok
        ? computedDigest.value
        : staleDigest;
      const unreferencedHex = unreferencedDigest.slice("sha256:".length);
      writeFileSync(
        join(unreferencedDir, METADATA_FILE),
        JSON.stringify({
          schema: CLIENT_METADATA_SCHEMA,
          tool: "antigravity",
          version: "1.9.7",
          dir: unreferencedDir,
          program: unreferencedProgram,
          programDigest: unreferencedDigest,
          installedAtMs: now(),
          verification: {
            algorithm: "sha512",
            checksum: `${unreferencedHex}${unreferencedHex}`,
            source: "https://example.invalid/manifest",
            signatureVerified: false,
            signatureKind: "none",
          },
        }),
      );
      const pinnedCand = pinSessionClients(home, [
        {
          id: "antigravity",
          program: unreferencedProgram,
          programDigest: unreferencedDigest,
          clientVersion: "1.9.7",
          pluginRoot: fx.scratch,
        },
      ]);
      expect(pinnedCand.ok).toBe(true);
      if (pinnedCand.ok) {
        try {
          await discardUnkeptCandidate(
            home,
            place,
            "antigravity",
            unreferencedDir,
            undefined,
            [],
            lockRoot,
          );
          expect(existsSync(unreferencedDir)).toBe(true);
        } finally {
          pinnedCand.value();
        }
      }
      // Once the session pin is released, discardUnkeptCandidate cleanly removes it
      await discardUnkeptCandidate(
        home,
        place,
        "antigravity",
        unreferencedDir,
        undefined,
        [],
        lockRoot,
      );
      expect(existsSync(unreferencedDir)).toBe(false);
    }, 60_000);
  },
);
