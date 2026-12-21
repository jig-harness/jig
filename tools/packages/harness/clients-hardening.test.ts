// Scope: security and data-integrity hardening tests for managed agent client
// updates: preserving rollback for unmanaged initial binaries, refusing to
// prune unmanaged directories, failing closed when an attempt record is
// corrupt, persisting verification refusals, propagating state persistence
// errors, and coordinating switches with `exclusiveInstallLock`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { attemptsDir } from "../../../packages/harness/src/attempts.ts";
import { switchInstallationTool } from "../../../packages/harness/src/clients/state.ts";
import {
  MS_PER_DAY,
  statePath,
} from "../../../packages/harness/src/clients/types.ts";
import {
  pruneClientVersions,
  readClientReport,
  rollbackClient,
  updateClients,
} from "../../../packages/harness/src/clients/update.ts";
import { newMark } from "../../../packages/harness/src/marked.ts";
import { readRecord } from "../../../packages/harness/src/installed.ts";
import { exclusiveInstallLock } from "../../../packages/harness/src/shared/gc-lock.ts";
import { now } from "../../../packages/harness/src/time.ts";
import { skipsIsolation } from "./isolated-host.ts";
import { installInto, startSuite, type Suite } from "./suite.ts";

const sha512 = (bytes: Buffer | string): string =>
  createHash("sha512").update(bytes).digest("hex");

function tarGzOf(
  dir: string,
  entries: readonly string[],
  outFile: string,
): Buffer {
  const ran = Bun.spawnSync(["tar", "-czf", outFile, "-C", dir, ...entries], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(ran, 0, "creating tar.gz");
  return readFileSync(outFile);
}

function makeFakeAgy(version: string): string {
  return `#!/bin/sh
case "$1" in
  --version) echo "antigravity ${version}"; exit 0 ;;
  login) echo "Signed in"; exit 0 ;;
esac
OUT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --add-dir) OUT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf 'version=%s\\n' "${version}" > "$OUT/smoke.txt"
cat > "$OUT/jig-result.json" <<'EOF'
{
  "schema": "jig-worker-result/v1",
  "summary": "smoke review ok",
  "artifacts": [{ "artifactId": "smoke", "kind": "log-summary", "relativePath": "smoke.txt" }],
  "threadOutcomes": [],
  "summaryOutcomes": []
}
EOF
echo '{"status":"SUCCESS","usage":{"input_tokens":10,"output_tokens":5}}'
exit 0
`;
}

describe.skipIf(skipsIsolation("client-hardening"))(
  "client update hardening",
  () => {
    let suite: Suite;
    let scratch: string;
    let agyProfile: string;
    let routes = new Map<
      string,
      (req: IncomingMessage, res: ServerResponse) => void
    >();
    let publisher: Server;
    let publisherUrl: string;
    let mockModel: Server;
    let mockModelPort: number;

    beforeAll(async () => {
      suite = await startSuite({ managed: true });
      scratch = realpathSync.native(
        mkdtempSync(join(tmpdir(), "jig-clients-harden-")),
      );
      agyProfile = join(scratch, "agy-profile");
      mkdirSync(join(agyProfile, ".gemini", "antigravity-cli"), {
        recursive: true,
        mode: 0o700,
      });
      chmodSync(agyProfile, 0o700);
      writeFileSync(
        join(
          agyProfile,
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        ),
        '{"token":"test-only"}\n',
        { mode: 0o600 },
      );

      publisher = createServer((req, res) => {
        const handler = routes.get(req.url ?? "");
        if (handler === undefined) {
          res.writeHead(404).end("not found");
          return;
        }
        handler(req, res);
      });
      await new Promise<void>((resolve) =>
        publisher.listen(0, "127.0.0.1", resolve),
      );
      const pubAddr = publisher.address();
      if (pubAddr === null || typeof pubAddr === "string")
        throw new Error("expected TCP server");
      publisherUrl = `http://127.0.0.1:${pubAddr.port}`;

      mockModel = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
      await new Promise<void>((resolve) =>
        mockModel.listen(0, "127.0.0.1", resolve),
      );
      const modelAddr = mockModel.address();
      if (modelAddr === null || typeof modelAddr === "string")
        throw new Error("expected TCP server");
      mockModelPort = modelAddr.port;
    }, 60_000);

    afterAll(() => {
      publisher?.close();
      mockModel?.close();
      suite?.stop();
      if (scratch !== undefined)
        rmSync(scratch, { recursive: true, force: true });
    });

    function publishAgy(version: string) {
      const dir = join(
        scratch,
        `pkg-agy-${version}-${Math.random().toString(16).slice(2)}`,
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "antigravity"), makeFakeAgy(version), {
        mode: 0o755,
      });
      const archive = tarGzOf(dir, ["antigravity"], join(dir, "cli.tar.gz"));
      routes.set("/manifests/linux_amd64.json", (_req, res) =>
        res.end(
          JSON.stringify({
            version,
            url: `${publisherUrl}/agy/${version}.tar.gz`,
            sha512: sha512(archive),
          }),
        ),
      );
      routes.set(`/agy/${version}.tar.gz`, (_req, res) => res.end(archive));
    }

    test("preserves rollback for unmanaged initial binary, never prunes unmanaged dirs, refuses prune on corrupt attempt, persists verify refusal, propagates state write failure, and locks switches", async () => {
      routes = new Map();
      const installed = await installInto(suite, "harden-host", suite.release, {
        tools: ["claude-code", "codex"],
      });
      expectSpawnExit(installed.ran, 0, "jig install");
      const home = join(installed.home, ".jig");
      const recPath = installed.recordFile;
      const rec = installed.record();
      const firstTool = rec.tools[0];
      if (!firstTool) throw new Error("expected tool");

      const userBinDir = join(scratch, "harden-user-bin");
      mkdirSync(userBinDir, { recursive: true, mode: 0o755 });
      const origBin = join(userBinDir, "agy");
      const siblingTool = join(userBinDir, "other-user-tool");
      writeFileSync(origBin, makeFakeAgy("1.6.0"), { mode: 0o555 });
      writeFileSync(siblingTool, "#!/bin/sh\necho keep-me\n", { mode: 0o755 });
      const origDigest = `sha256:${createHash("sha256").update(readFileSync(origBin)).digest("hex")}`;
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
        JIG_ANTIGRAVITY_HOME: agyProfile,
        JIG_ANTIGRAVITY_HOSTS: `127.0.0.1:${mockModelPort}`,
      };
      const place = {
        recordPath: recPath,
        caller: { cwd: process.cwd(), uid: process.getuid?.() },
        running: { platform: "linux-x64", executable: rec.harness.path },
      };

      // 1. First update from unmanaged binary -> 1.6.1 preserves rollback to origBin
      publishAgy("1.6.1");
      const up1 = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: publisherUrl },
      });
      expect(up1.ok).toBe(true);
      const rolled = await rollbackClient({ home, place, tool: "antigravity" });
      expect(rolled.ok).toBe(true);
      if (rolled.ok) expect(rolled.value.program).toBe(origBin);

      // Switch forward through 1.6.1 -> 1.6.2, then prune far in the future: userBinDir survives
      const up1Again = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: publisherUrl },
      });
      expect(up1Again.ok).toBe(true);
      publishAgy("1.6.2");
      const up2 = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: publisherUrl },
      });
      expect(up2.ok).toBe(true);
      const prunedUnmanaged = await pruneClientVersions(home, place, {
        pruneDays: 1,
        nowMs: now() + 30 * MS_PER_DAY,
      });
      expect(prunedUnmanaged.ok).toBe(true);
      expect(existsSync(userBinDir)).toBe(true);
      expect(existsSync(siblingTool)).toBe(true);

      // 2. Corrupt attempt record in attemptsDir refuses pruning (fail closed)
      const attDir = attemptsDir(recPath);
      mkdirSync(attDir, { recursive: true, mode: 0o700 });
      const badMark = newMark();
      const corruptAttempt = join(attDir, `${badMark.JIG_WORKER_ATTEMPT}.json`);
      writeFileSync(corruptAttempt, "{not-valid-json", { mode: 0o600 });
      const pruneCorrupt = await pruneClientVersions(home, place, {
        pruneDays: 0,
        nowMs: now() + 30 * MS_PER_DAY,
      });
      expect(pruneCorrupt.ok).toBe(false);
      rmSync(corruptAttempt, { force: true });

      // 3. Publisher verification failure records refusal in state.json & report
      routes.set("/manifests/linux_amd64.json", (_req, res) =>
        res.end(
          JSON.stringify({
            version: "1.6.8",
            url: `${publisherUrl}/agy/bad-hash.tar.gz`,
            sha512: "f".repeat(128),
          }),
        ),
      );
      routes.set("/agy/bad-hash.tar.gz", (_req, res) =>
        res.end(Buffer.from("corrupted-payload")),
      );
      const badVerify = await updateClients({
        home,
        place,
        tools: ["antigravity"],
        env,
        allowLoopbackSource: true,
        sources: { antigravityBaseUrl: publisherUrl },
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

      // 4. Persistence failure when saving state.json AFTER readClientState & switch must propagate and roll back installation.json
      publishAgy("1.6.9");
      const orig169 = routes.get("/agy/1.6.9.tar.gz");
      routes.set("/agy/1.6.9.tar.gz", (req, res) => {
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
        sources: { antigravityBaseUrl: publisherUrl },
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

      // 5. Concurrent exclusiveInstallLock contention refuses switchInstallationTool cleanly
      const lockRoot = join(scratch, "install-lock-contention");
      await exclusiveInstallLock(async () => {
        const contended = await switchInstallationTool(
          place,
          "antigravity",
          {
            program: origBin,
            programDigest: origDigest,
            version: "1.6.0",
          },
          lockRoot,
        );
        expect(contended.ok).toBe(false);
        if (!contended.ok)
          expect(contended.code).toBe("dependency-unavailable");
      }, lockRoot);
    }, 60_000);
  },
);
