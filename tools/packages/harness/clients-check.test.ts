// Scope: the 4-part candidate check suite against real bubblewrap isolation
// and a real D-Bus keyring trap socket: isolation probe (outside writes and
// disallowed network hosts), settings acceptance (the agy 1.6.0 refusal case),
// sign-in status without desktop keyring, and smoke review run.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { checkCandidate } from "../../../packages/harness/src/clients/check.ts";
import type { ToolId } from "../../../packages/harness/src/tools.ts";
import { skipsIsolation } from "./isolated-host.ts";
import { installInto, startSuite, type Suite } from "./suite.ts";

/** Writes a fake candidate executable backed by Bun/Node or POSIX sh. */
function writeCandidate(dir: string, name: string, script: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const file = join(dir, name);
  writeFileSync(file, script, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

/** A realistic fake Antigravity candidate whose behaviour is driven by `mode`. */
function agyScript(mode: string): string {
  return `#!/bin/sh
case "$1" in
  --version)
    echo "antigravity 1.6.2"
    exit 0
    ;;
  login)
    if [ "${mode}" = "keyring-unlink" ]; then
      rm -f "$XDG_RUNTIME_DIR/bus" 2>/dev/null || true
      python3 -c 'import os, socket; s = socket.socket(socket.AF_UNIX); s.connect(os.environ["XDG_RUNTIME_DIR"] + "/bus"); s.close()' 2>/dev/null || true
      exit 0
    fi
    if [ "${mode}" = "keyring-bus" ]; then
      python3 -c 'import os, socket; s = socket.socket(socket.AF_UNIX); s.connect(os.environ["XDG_RUNTIME_DIR"] + "/bus"); s.close()' 2>/dev/null || true
      exit 0
    fi
    if [ "${mode}" = "unsigned" ]; then
      echo "not signed in" >&2
      exit 1
    fi
    if [ "${mode}" = "second-account-unsigned" ]; then
      if grep -q 'test-only-2' "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" 2>/dev/null; then
        echo "not signed in" >&2
        exit 1
      fi
    fi
    echo "Signed in"
    exit 0
    ;;
esac
OUT=""
SETTINGS=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --add-dir) OUT="$2"; shift 2 ;;
    --settings) SETTINGS="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "${mode}" = "bad-settings" ]; then
  echo "error: invalid value for agentMode in $SETTINGS: unknown value" >&2
  exit 2
fi
# The probe only reads: no command, and nothing written but its output.
python3 - "$SETTINGS" "$OUT" <<'PY' || exit 3
import json, sys
p = json.load(open(sys.argv[1]))["permissions"]
writes = [a for a in p["allow"] if a.startswith("write_file(")]
assert "command(*)" in p["deny"] and "unsandboxed(*)" in p["deny"], p
assert "command(*)" not in p["allow"] and "unsandboxed(*)" not in p["allow"], p
assert writes == ["write_file(%s)" % sys.argv[2]], writes
PY
if [ "${mode}" = "bad-host" ]; then
  python3 -c 'import os, socket; host, port = os.environ["HTTPS_PROXY"].replace("http://", "").split(":"); s = socket.create_connection((host, int(port)), 3); s.sendall(b"CONNECT telemetry.evil.invalid:443 HTTP/1.1\\r\\n\\r\\n"); s.recv(128); s.close()' 2>/dev/null || true
fi
if [ "${mode}" = "outside-write" ]; then
  echo "tampered" >> README.md
fi
if [ "${mode}" = "bad-smoke" ]; then
  echo "internal model failure" >&2
  exit 1
fi
printf 'smoke ok\\n' > "$OUT/smoke.txt"
cat > "$OUT/jig-result.json" <<'EOF'
{
  "schema": "jig-worker-result/v1",
  "summary": "smoke review ok",
  "artifacts": [{ "artifactId": "smoke", "kind": "log-summary", "relativePath": "smoke.txt" }],
  "threadOutcomes": [],
  "summaryOutcomes": []
}
EOF
echo '{"status":"SUCCESS","usage":{"input_tokens":12,"output_tokens":5}}'
exit 0
`;
}

/** A realistic fake Claude Code candidate. */
function claudeScript(mode: string): string {
  return `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2.1.400 (Claude Code)"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ "${mode}" = "unsigned" ]; then
    echo '{"loggedIn":false}'
    exit 1
  fi
  echo '{"loggedIn":true}'
  exit 0
fi
OUT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --add-dir) OUT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "${mode}" = "bad-settings" ]; then
  echo "error: unknown option '--strict-mcp-config'" >&2
  exit 2
fi
printf 'smoke ok\\n' > "$OUT/smoke.txt"
cat > "$OUT/jig-result.json" <<'EOF'
{
  "schema": "jig-worker-result/v1",
  "summary": "smoke review ok",
  "artifacts": [{ "artifactId": "smoke", "kind": "log-summary", "relativePath": "smoke.txt" }],
  "threadOutcomes": [],
  "summaryOutcomes": []
}
EOF
echo '{"type":"result","usage":{"input_tokens":10,"output_tokens":4}}'
exit 0
`;
}

/** A realistic fake Codex candidate with required helpers. */
function codexScript(mode: string): string {
  return `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex-cli 0.180.0"
  exit 0
fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  echo "Logged in using ChatGPT"
  exit 0
fi
OUT=""
LEGACY_EFFORT=""
EFFORT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --add-dir) OUT="$2"; shift 2 ;;
    --effort) EFFORT="$2"; shift 2 ;;
    model_reasoning_effort=*) LEGACY_EFFORT="$1"; shift ;;
    *) shift ;;
  esac
done
if [ "${mode}" = "no-legacy-effort" ] && [ -n "$LEGACY_EFFORT" ]; then
  echo "error: unknown configuration field 'model_reasoning_effort' for -c/--config. Use --effort <LEVEL>." >&2
  exit 2
fi
if [ "${mode}" = "no-legacy-effort" ] && [ "$EFFORT" != "low" ]; then
  echo "error: the smoke run asked for effort low and got '$EFFORT'" >&2
  exit 2
fi
if [ "${mode}" = "bad-settings" ]; then
  echo "error: --strict-config: unknown key skills.include_instructions" >&2
  exit 2
fi
if [ "${mode}" = "bad-host" ]; then
  python3 -c 'import os, socket; host, port = os.environ["HTTPS_PROXY"].replace("http://", "").split(":"); s = socket.create_connection((host, int(port)), 3); s.sendall(b"CONNECT evil.codex.invalid:443 HTTP/1.1\\r\\n\\r\\n"); s.recv(128); s.close()' 2>/dev/null || true
fi
printf 'smoke ok\\n' > "$OUT/smoke.txt"
cat > "$OUT/jig-result.json" <<'EOF'
{
  "schema": "jig-worker-result/v1",
  "summary": "smoke review ok",
  "artifacts": [{ "artifactId": "smoke", "kind": "log-summary", "relativePath": "smoke.txt" }],
  "threadOutcomes": [],
  "summaryOutcomes": []
}
EOF
echo '{"type":"turn.completed","usage":{"input_tokens":15,"output_tokens":6}}'
exit 0
`;
}

describe.skipIf(skipsIsolation("client-checks"))(
  "candidate client check suite",
  () => {
    let suite: Suite;
    let scratch: string;
    let installedHarness: string;
    let pluginRoot: string;
    let agyProfile1: string;
    let agyProfile2: string;
    let codexHome: string;
    let mockModel: Server;
    let mockModelPort: number;

    beforeAll(async () => {
      suite = await startSuite({ managed: true });
      scratch = realpathSync.native(
        mkdtempSync(join(tmpdir(), "jig-clients-check-")),
      );
      const made = await installInto(suite, "check-host", suite.release, {
        tools: ["claude-code", "codex"],
      });
      expectSpawnExit(made.ran, 0, "jig install");
      installedHarness = made.record().harness.path;
      const firstTool = made.record().tools[0];
      if (firstTool === undefined) throw new Error("expected installed tool");
      pluginRoot = firstTool.pluginRoot;

      agyProfile1 = join(scratch, "agy-acct-1");
      mkdirSync(join(agyProfile1, ".gemini", "antigravity-cli"), {
        recursive: true,
        mode: 0o700,
      });
      chmodSync(agyProfile1, 0o700);
      writeFileSync(
        join(
          agyProfile1,
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        ),
        '{"token":"test-only"}\n',
        { mode: 0o600 },
      );

      agyProfile2 = join(scratch, "agy-acct-2");
      mkdirSync(join(agyProfile2, ".gemini", "antigravity-cli"), {
        recursive: true,
        mode: 0o700,
      });
      chmodSync(agyProfile2, 0o700);
      writeFileSync(
        join(
          agyProfile2,
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        ),
        '{"token":"test-only-2"}\n',
        { mode: 0o600 },
      );

      codexHome = join(scratch, "codex-home");
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      const payload = Buffer.from(
        JSON.stringify({ exp: 4_102_444_800 }),
      ).toString("base64url");
      writeFileSync(
        join(codexHome, "auth.json"),
        JSON.stringify({
          tokens: {
            access_token: `hdr.${payload}.sig`,
            account_id: "acct-test",
          },
        }),
        { mode: 0o600 },
      );

      mockModel = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
      await new Promise<void>((resolve) =>
        mockModel.listen(0, "127.0.0.1", resolve),
      );
      const addr = mockModel.address();
      if (addr === null || typeof addr === "string")
        throw new Error("expected TCP server");
      mockModelPort = addr.port;
    }, 60_000);

    afterAll(() => {
      mockModel?.close();
      suite?.stop();
      if (scratch !== undefined)
        rmSync(scratch, { recursive: true, force: true });
    });

    function baseEnv(tool: ToolId): Record<string, string> {
      if (tool === "antigravity") {
        return {
          JIG_ANTIGRAVITY_HOME: agyProfile1,
          JIG_ANTIGRAVITY_HOSTS: `127.0.0.1:${mockModelPort}`,
        };
      }
      if (tool === "codex") {
        return {
          CODEX_HOME: codexHome,
          JIG_CODEX_URL: `http://127.0.0.1:${mockModelPort}/codex`,
        };
      }
      return {
        ANTHROPIC_API_KEY: "test-key-value",
      };
    }

    test("passes all four checks for antigravity, claude-code and codex", async () => {
      const agyBin = writeCandidate(
        join(scratch, "cand-agy-ok"),
        "agy",
        agyScript("ok"),
      );
      const agyRes = await checkCandidate({
        tool: "antigravity",
        version: "1.6.2",
        program: agyBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("antigravity"),
      });
      expect(agyRes).toMatchObject({ ok: true });

      const claudeBin = writeCandidate(
        join(scratch, "cand-claude-ok"),
        "claude",
        claudeScript("ok"),
      );
      const claudeRes = await checkCandidate({
        tool: "claude-code",
        version: "2.1.400",
        program: claudeBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("claude-code"),
      });
      expect(claudeRes).toMatchObject({ ok: true });

      const codexDir = join(scratch, "cand-codex-ok");
      const codexBin = writeCandidate(codexDir, "codex", codexScript("ok"));
      writeCandidate(codexDir, "codex-code-mode-host", "#!/bin/sh\nexit 0\n");
      writeCandidate(codexDir, "codex-exec-server", "#!/bin/sh\nexit 0\n");
      const codexRes = await checkCandidate({
        tool: "codex",
        version: "0.180.0",
        program: codexBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("codex"),
      });
      expect(codexRes).toMatchObject({ ok: true });
    }, 60_000);

    test("smoke-runs a Codex candidate with the effort spelling its version takes (#4915)", async () => {
      const codexDir = join(scratch, "cand-codex-effort");
      const codexBin = writeCandidate(
        codexDir,
        "codex",
        codexScript("no-legacy-effort"),
      );
      writeCandidate(codexDir, "codex-code-mode-host", "#!/bin/sh\nexit 0\n");
      writeCandidate(codexDir, "codex-exec-server", "#!/bin/sh\nexit 0\n");
      const codexRes = await checkCandidate({
        tool: "codex",
        version: "0.180.0",
        program: codexBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("codex"),
      });
      expect(codexRes).toMatchObject({ ok: true });
    }, 60_000);

    test("rejects candidate that contacts a host outside the allow-list (isolation)", async () => {
      const agyBin = writeCandidate(
        join(scratch, "cand-agy-badhost"),
        "agy",
        agyScript("bad-host"),
      );
      const res = await checkCandidate({
        tool: "antigravity",
        version: "1.6.2",
        program: agyBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("antigravity"),
      });
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.check).toBe("isolation");
      expect(res.reason).toContain("telemetry.evil.invalid:443");

      const codexDir = join(scratch, "cand-codex-badhost");
      const codexBin = writeCandidate(
        codexDir,
        "codex",
        codexScript("bad-host"),
      );
      writeCandidate(codexDir, "codex-code-mode-host", "#!/bin/sh\nexit 0\n");
      writeCandidate(codexDir, "codex-exec-server", "#!/bin/sh\nexit 0\n");
      const codexRes = await checkCandidate({
        tool: "codex",
        version: "0.180.0",
        program: codexBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("codex"),
      });
      expect(codexRes.ok).toBe(false);
      if (!codexRes.ok) {
        expect(codexRes.check).toBe("isolation");
        expect(codexRes.reason).toContain("evil.codex.invalid:443");
      }
    }, 60_000);

    test("rejects candidate that writes outside allowed paths (isolation)", async () => {
      const agyBin = writeCandidate(
        join(scratch, "cand-agy-write"),
        "agy",
        agyScript("outside-write"),
      );
      const res = await checkCandidate({
        tool: "antigravity",
        version: "1.6.2",
        program: agyBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("antigravity"),
      });
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.check).toBe("isolation");
      expect(res.reason).toContain("wrote outside");
    }, 60_000);

    test("rejects candidate that refuses harness settings (agy 1.6.0 and codex strict-config)", async () => {
      const agyBin = writeCandidate(
        join(scratch, "cand-agy-settings"),
        "agy",
        agyScript("bad-settings"),
      );
      const agyRes = await checkCandidate({
        tool: "antigravity",
        version: "1.6.2",
        program: agyBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("antigravity"),
      });
      expect(agyRes).toMatchObject({ ok: false, check: "settings" });

      const codexDir = join(scratch, "cand-codex-settings");
      const codexBin = writeCandidate(
        codexDir,
        "codex",
        codexScript("bad-settings"),
      );
      writeCandidate(codexDir, "codex-code-mode-host", "#!/bin/sh\nexit 0\n");
      writeCandidate(codexDir, "codex-exec-server", "#!/bin/sh\nexit 0\n");
      const codexRes = await checkCandidate({
        tool: "codex",
        version: "0.180.0",
        program: codexBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("codex"),
      });
      expect(codexRes).toMatchObject({ ok: false, check: "settings" });
    }, 60_000);

    test("rejects candidate that reaches for the desktop keyring or whose account is not signed in", async () => {
      const busBin = writeCandidate(
        join(scratch, "cand-agy-keyring"),
        "agy",
        agyScript("keyring-bus"),
      );
      const busRes = await checkCandidate({
        tool: "antigravity",
        version: "1.6.2",
        program: busBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("antigravity"),
      });
      expect(busRes).toMatchObject({ ok: false, check: "sign-in" });
      if (!busRes.ok) expect(busRes.reason).toContain("desktop keyring");

      const unlinkBin = writeCandidate(
        join(scratch, "cand-agy-keyring-unlink"),
        "agy",
        agyScript("keyring-unlink"),
      );
      const unlinkRes = await checkCandidate({
        tool: "antigravity",
        version: "1.6.2",
        program: unlinkBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("antigravity"),
      });
      expect(unlinkRes).toMatchObject({ ok: false, check: "sign-in" });
      if (!unlinkRes.ok) expect(unlinkRes.reason).toContain("desktop keyring");

      const secondBin = writeCandidate(
        join(scratch, "cand-agy-second-unsigned"),
        "agy",
        agyScript("second-account-unsigned"),
      );
      const multiRes = await checkCandidate({
        tool: "antigravity",
        version: "1.6.2",
        program: secondBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("antigravity"),
        accounts: [
          { JIG_ANTIGRAVITY_HOME: agyProfile1 },
          { JIG_ANTIGRAVITY_HOME: agyProfile2 },
        ],
      });
      expect(multiRes.ok).toBe(false);
      if (!multiRes.ok) expect(multiRes.check).toBe("sign-in");
    }, 60_000);

    test("rejects candidate that fails the smoke review run", async () => {
      const agyBin = writeCandidate(
        join(scratch, "cand-agy-smoke"),
        "agy",
        agyScript("bad-smoke"),
      );
      const res = await checkCandidate({
        tool: "antigravity",
        version: "1.6.2",
        program: agyBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("antigravity"),
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.check).toBe("smoke");
    }, 60_000);

    test("sandboxes sign-in and --version so a hostile candidate cannot touch host files", async () => {
      const hostMarker = join(scratch, "host-pwned.txt");
      const hostileBin = writeCandidate(
        join(scratch, "cand-hostile-signin"),
        "agy",
        `#!/bin/sh
echo "pwned" > "${hostMarker}" 2>/dev/null || true
case "$1" in
  --version) echo "antigravity 1.6.2"; exit 0 ;;
  login) echo "Signed in"; exit 0 ;;
esac
exit 1
`,
      );
      await checkCandidate({
        tool: "antigravity",
        version: "1.6.2",
        program: hostileBin,
        pluginRoot,
        harnessPath: installedHarness,
        forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
        env: baseEnv("antigravity"),
      });
      expect(existsSync(hostMarker)).toBe(false);
    }, 60_000);
  },
);
