/**
 * Fixture for the `jig worker run` end-to-end suites: a throwaway home and
 * state directory, a seeded repository with a git remote, fake harness
 * binaries, fake credentials and the parent's own secrets in the environment,
 * with the helpers that run the CLI against it. A test file calls
 * `cleanupTempDirs` after each test to remove the directories it made.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

export const JIG_SCRIPT = resolve(import.meta.dir, "../../jig.ts");
export const BUNFIG = resolve(import.meta.dir, "../../gc/bunfig.toml");
export const SECRET_KEY = "sk-worker-test-secret-0123456789abcdef";

const tempDirs: string[] = [];

export function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined)
    throw new Error(`expected ${label} to be defined`);
  return value;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-worker-e2e-"));
  tempDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

export function gitSync(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(res, 0, `git ${args.join(" ")}`);
  return res.stdout.toString();
}

function writeExecutable(path: string, content: string): string {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
}

function makeRepo(baseDir: string, jigYaml: string): string {
  const origin = join(baseDir, "origin.git");
  const seed = join(baseDir, "seed");
  const clone = join(baseDir, "repo");
  mkdirSync(seed, { recursive: true });
  gitSync(baseDir, "init", "-q", "--bare", "-b", "main", origin);
  gitSync(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(seed, "b.ts"), "export const b = 2;\n");
  writeFileSync(join(seed, ".gitignore"), "cache/\n");
  mkdirSync(join(seed, ".config"), { recursive: true });
  writeFileSync(join(seed, ".config/jig.yaml"), jigYaml);
  gitSync(seed, "add", "-A");
  gitSync(seed, "commit", "-q", "-m", "seed");
  gitSync(seed, "push", "-q", origin, "main");
  gitSync(baseDir, "clone", "-q", origin, clone);
  return clone;
}

const FAKE_CLAUDE = `#!/bin/sh
id="$$-$RANDOM"
cat > "$FAKE_LOG/$id.stdin"
for a in "$@"; do printf '[%s]\\n' "$a"; done > "$FAKE_LOG/$id.argv"
env > "$FAKE_LOG/$id.env"
date +%s%N > "$FAKE_LOG/$id.started"
case "$FAKE_MODE" in
  ok)
    if [ -n "$FAKE_SLEEP" ]; then sleep "$FAKE_SLEEP"; fi
    date +%s%N > "$FAKE_LOG/$id.finished"
    printf '{"type":"result","subtype":"success","is_error":false,"num_turns":2,"result":"Found constant in a.ts:1 and b.ts:1 (token %s)","total_cost_usd":0.025,"usage":{"input_tokens":100,"cache_creation_input_tokens":10,"cache_read_input_tokens":400,"output_tokens":50}}' "$ANTHROPIC_AUTH_TOKEN"
    ;;
  blocked)
    printf '{"is_error":false,"result":"BLOCKED: Which module owns the schema?","usage":{"input_tokens":20,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":10}}'
    ;;
  fail)
    echo "boom $ANTHROPIC_AUTH_TOKEN" >&2
    exit 3
    ;;
  hang)
    printf 'partial answer before timeout\\n'
    sleep 30 &
    echo $! > "$FAKE_LOG/$id.bgpid"
    wait
    ;;
  mutate-tracked)
    echo "export const a = 999;" > a.ts
    printf '{"is_error":false,"result":"edited a.ts","usage":{}}'
    ;;
  mutate-untracked)
    echo "oops" > rogue.txt
    printf '{"is_error":false,"result":"wrote rogue.txt","usage":{}}'
    ;;
  mutate-ignored)
    mkdir -p cache
    echo "cached" > cache/build.tmp
    printf '{"is_error":false,"result":"checked a.ts:1","usage":{}}'
    ;;
  patch-edit)
    if grep -q "BRIEF_ONE" "$FAKE_LOG/$id.stdin"; then
      echo "export const a = 10;" > a.ts
      echo "export const createdOne = true;" > new-one.ts
      printf '{"is_error":false,"result":"patched a.ts:1 and new-one.ts:1","usage":{}}'
    else
      echo "export const b = 20;" > b.ts
      git -c user.name=W -c user.email=w@example.com add b.ts
      git -c user.name=W -c user.email=w@example.com commit -q -m "worker commit"
      mkdir -p "app/[id]"
      echo "export const createdTwo = true;" > "app/[id]/page.tsx"
      printf '{"is_error":false,"result":"patched b.ts:1 and app/[id]/page.tsx:1","usage":{}}'
    fi
    ;;
  patch-fail)
    echo "dirty" > a.ts
    echo "patch failed" >&2
    exit 4
    ;;
  patch-hang)
    echo "dirty" > a.ts
    sleep 30 &
    echo $! > "$FAKE_LOG/$id.bgpid"
    wait
    ;;
  inplace-edit)
    echo "export const a = 42;" > a.ts
    printf '{"is_error":false,"result":"updated a.ts:1 in place","usage":{}}'
    ;;
  turn-cap)
    printf '{"type":"assistant","message":{"content":[{"type":"text","text":"wrap-up answer in a.ts:1 (token %s)"}]}}\n' "$ANTHROPIC_AUTH_TOKEN"
    printf '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":4,"errors":["Reached maximum number of turns (3)"],"terminal_reason":"max_turns","total_cost_usd":0.01,"usage":{"input_tokens":90,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":20}}\n'
    ;;
  assistant-hang)
    printf '{"type":"assistant","message":{"content":[{"type":"text","text":"streamed partial answer a.ts:1"}]}}\n'
    sleep 30 &
    echo $! > "$FAKE_LOG/$id.bgpid"
    wait
    ;;
  error-at-cap)
    printf '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":3,"result":"other error in a.ts:1"}'
    ;;
  no-subtype-at-cap)
    printf '{"type":"result","is_error":true,"num_turns":3,"terminal_reason":"max_turns","result":"cap stop in a.ts:1"}'
    ;;
  long-partial)
    printf '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":1,"result":"'
    printf '%01500d' 0
    printf 'TAILMARKER a.ts:1"}'
    exit 3
    ;;
  fail-partial)
    printf 'partial claude answer in a.ts:1 (token %s)' "$ANTHROPIC_AUTH_TOKEN"
    echo "boom $ANTHROPIC_AUTH_TOKEN" >&2
    exit 3
    ;;
esac
`;

const FAKE_CODEX = `#!/bin/sh
id="codex-$$"
cat > "$FAKE_LOG/$id.stdin"
for a in "$@"; do printf '[%s]\\n' "$a"; done > "$FAKE_LOG/$id.argv"
env > "$FAKE_LOG/$id.env"
case "$FAKE_MODE" in
  mutate-tracked)
    echo "export const a = 999;" > a.ts
    printf 'edited a.ts:1\\n'
    ;;
  fail-partial)
    printf 'partial codex answer in a.ts:1\\n'
    echo "boom codex" >&2
    exit 3
    ;;
  *)
    printf 'Codex scout saw a.ts:1\\n'
    ;;
esac
`;

const FAKE_OPENCODE = `#!/bin/sh
id="oc-$$"
for a in "$@"; do printf '[%s]\\n' "$a"; done > "$FAKE_LOG/$id.argv"
env > "$FAKE_LOG/$id.env"
cp "$XDG_CONFIG_HOME/opencode/opencode.json" "$FAKE_LOG/$id.policy.json"
printf '{"type":"text","sessionID":"ses_1234567890","part":{"text":"OpenCode checked a.ts:1"}}\\n'
printf '{"type":"step_finish","sessionID":"ses_1234567890","part":{"cost":0.012,"tokens":{"input":80,"output":30,"reasoning":5,"cache":{"read":200,"write":10}}}}\\n'
`;

interface HarnessFixture {
  dir: string;
  home: string;
  jigHome: string;
  binDir: string;
  logDir: string;
  profileDir: string;
  repo: string;
  stateDir: string;
  baseEnv: Record<string, string>;
}

/** A directory the host's own files can live in: beneath the home, owner-only. */
function makeProfileDir(): string {
  const dir = mkdtempSync(join(homedir(), ".jig-worker-profile-"));
  tempDirs.push(dir);
  return dir;
}

export function createFixture(
  options: { jigYaml?: string; credScript?: string } = {},
): HarnessFixture {
  const dir = makeTempDir();
  const home = join(dir, "home");
  const jigHome = join(home, ".jig");
  const binDir = join(dir, "bin");
  const logDir = join(dir, "log");
  mkdirSync(jigHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const claudeCfg = join(home, "profiles", "claude-router");
  const codexCfg = join(home, "profiles", "codex-sub");
  const ocCfg = join(home, "profiles", "oc-router");
  mkdirSync(claudeCfg, { recursive: true });
  mkdirSync(codexCfg, { recursive: true });
  mkdirSync(ocCfg, { recursive: true });

  writeExecutable(join(binDir, "claude"), FAKE_CLAUDE);
  writeExecutable(join(binDir, "codex"), FAKE_CODEX);
  writeExecutable(join(binDir, "opencode"), FAKE_OPENCODE);
  const credBin = writeExecutable(
    join(binDir, "cred-helper"),
    options.credScript ?? `#!/bin/sh\nprintf '%s' '${SECRET_KEY}'\n`,
  );

  writeFileSync(
    join(jigHome, "dispatch.yaml"),
    `credential_command: [${credBin}]
credential_env: [VAULT_SESSION_TOKEN]
accounts:
  - name: router-claude
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/router/credential
    billing: pay-per-token
    spend_cap: { daily: "25.00", per_run: "2.00", timezone: UTC }
    max_per_account: 4
  - name: sub-codex
    vendor: codex
    config_dir: ${codexCfg}
    identity: user@example.com
    max_per_account: 2
  - name: router-oc
    kind: provider
    harness: opencode
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/oc/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00", timezone: UTC }
    max_per_account: 2
workers:
  max_concurrency: 4
  default_timeout: 30s
  ttl: 24h
  roles:
    scout:
      account: router-claude
      effort: low
    implement:
      account: router-claude
    codex_scout:
      account: sub-codex
    oc_scout:
      account: router-oc
    timed_scout:
      account: router-claude
      timeout: 90s
`,
  );

  const repo = makeRepo(
    dir,
    options.jigYaml ??
      "dispatch:\n  allowed_providers: [anthropic, openai, openrouter]\n",
  );
  const stateDir = join(home, ".local", "state", "jig", "workers");

  const baseEnv: Record<string, string> = {
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    HOME: home,
    JIG_HOME: jigHome,
    FAKE_LOG: logDir,
    FAKE_MODE: "ok",
    RRC_DEADLINE_GRACE_MS: "100",
    CLAUDE_CODE_SESSION_ID: "parent-sess-42",
    JIG_SESSION_ID: "session-7f3a",
    // Ambient parent secrets that must be stripped before spawning.
    ANTHROPIC_API_KEY: "parent-anthropic-secret",
    CLAUDE_CODE_OAUTH_TOKEN: "parent-oauth-secret",
    CLAUDECODE: "1",
    CODEX_THREAD_ID: "parent-codex-thread",
    VAULT_SESSION_TOKEN: "vault-secret-for-cred-cmd-only",
    LINEAR_API_KEY: "parent-linear-secret",
    TELEGRAM_BOT_TOKEN: "parent-telegram-secret",
    SSH_AUTH_SOCK: "/tmp/parent-ssh.sock",
    KEEP_BENIGN_VAR: "still-here",
  };

  return {
    dir,
    home,
    jigHome,
    binDir,
    logDir,
    profileDir: makeProfileDir(),
    repo,
    stateDir,
    baseEnv,
  };
}

export function runJig(
  fx: HarnessFixture,
  args: string[],
  envOverrides: Record<string, string> = {},
) {
  return Bun.spawnSync(
    ["bun", "--no-env-file", `--config=${BUNFIG}`, JIG_SCRIPT, ...args],
    {
      cwd: fx.repo,
      env: { ...fx.baseEnv, ...envOverrides },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

export function writeBrief(dir: string, name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

/** A brief profile the host writes owner-only, as CONFIGURATION.md asks. */
export function writeProfile(dir: string, name: string, text: string): string {
  const path = writeBrief(dir, name, text);
  chmodSync(path, 0o600);
  return path;
}

export function allTextUnder(root: string): string {
  if (!existsSync(root)) return "";
  const chunks: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else chunks.push(readFileSync(p, "utf8"));
    }
  };
  walk(root);
  return chunks.join("\n");
}
