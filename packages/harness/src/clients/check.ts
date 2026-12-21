// Scope: four-part verification suite for a candidate agent client binary:
// (1) sign-in status across all configured accounts without reaching the
// desktop keyring (enforced with NO_KEYRING plus a live trap socket at
// $XDG_RUNTIME_DIR/bus), (2) harness settings accepted without unknown-key or
// unknown-value refusal, (3) real bubblewrap isolation probe (no writes
// outside allowed paths and no network host beyond the allow-list), and
// (4) one read-only smoke review run producing a valid result and token usage.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { AGENT_HOME, type Environment, isolatedEnv } from "../agent-env.ts";
import {
  ANTIGRAVITY_PROFILE_ENV,
  antigravityEnvOverrides,
  antigravityHome,
  antigravityHostsOf,
  antigravityVersionProblem,
  classifyAntigravityFailure,
  createAntigravitySettingsFile,
  NO_KEYRING,
  redactOAuthText,
  validateProfileDir,
} from "../antigravity.ts";
import { codexUrlOf } from "../codex-gateway.ts";
import { ISOLATED_COMMAND } from "../isolated-agent.ts";
import {
  type Expected,
  GATEWAY,
  HARNESS,
  identityAt,
  namespacesHere,
  OBJECTS,
  type Place,
  VERIFIED,
} from "../isolation-check.ts";
import { modelHostOf } from "../model-gateway.ts";
import type { Forge } from "../record.ts";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";
import { parseResult, RESULT_FILE } from "../result.ts";
import { fields, parseJson } from "../shape.ts";
import { isolatedTool, TOOLS, type ToolId } from "../tools.ts";
import {
  type ObservingGateway,
  openObservingCodexGateway,
  openObservingConnectGateway,
} from "./check-gateway.ts";
import type { ClientCheckName } from "./types.ts";

const BUBBLEWRAP = "/usr/bin/bwrap";
const SYSTEM_FILES = [
  "/etc/alternatives",
  "/etc/group",
  "/etc/ld.so.cache",
  "/etc/localtime",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/ssl/certs",
];
const SYSTEM_TOPS = ["/bin", "/lib", "/lib32", "/lib64", "/sbin"];
const PRIVATE_ON_HOST = [
  "/run/containerd",
  "/run/dbus",
  "/run/docker.sock",
  "/run/podman",
  "/run/systemd",
  "/run/user",
  "/var/run",
];
const PRIVATE_IN_HOME = [
  ".aws",
  ".claude",
  ".claude.json",
  ".codex",
  ".config/gh",
  ".config/git",
  ".docker",
  ".git-credentials",
  ".gitconfig",
  ".gnupg",
  ".jig/dispatcher",
  ".jig/harness/installation.json",
  ".kube",
  ".netrc",
  ".npmrc",
  ".ssh",
];

const KEYRING_RE =
  /\b(?:org\.freedesktop\.secrets|gnome-keyring|kwallet|desktop keyring|secret[- ]service|libsecret)\b/i;
const SETTINGS_REFUSAL_RE =
  /\b(?:unknown[- ]?(?:key|value|option|flag|field|setting|config)|invalid[- ]?(?:setting|config|value|option|flag)|unrecognized (?:option|flag|argument|field|key)|strict-config|failed to parse settings|unsupported value)\b/i;
const AUTH_REFUSAL_RE =
  /\b(?:401\b|unauthorized|unauthenticated|authentication required|not signed in|invalid credentials)\b/i;

const DEFAULT_SMOKE_MODEL: Readonly<Record<ToolId, string>> = {
  "claude-code": "claude-haiku-4-5-20251001",
  codex: "gpt-5.3-codex",
  antigravity: "gemini-2.5-flash",
};

export interface CandidateCheckRequest {
  readonly tool: ToolId;
  readonly version: string;
  readonly program: string;
  readonly pluginRoot: string;
  readonly harnessPath: string;
  readonly forges: readonly Forge[];
  readonly env: Environment;
  /** Optional per-account environment overrides; defaults to `[env]`. */
  readonly accounts?: readonly Environment[] | undefined;
  /** Currently active client directory to verify remains byte-identical. */
  readonly activeDir?: string | undefined;
  readonly smokeModel?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export type CandidateCheckOutcome =
  | {
      readonly ok: true;
      readonly checks: readonly ClientCheckName[];
    }
  | {
      readonly ok: false;
      readonly check: ClientCheckName;
      readonly reason: string;
    };

const failCheck = (
  check: ClientCheckName,
  reason: string,
): Extract<CandidateCheckOutcome, { ok: false }> => ({
  ok: false,
  check,
  reason: redactOAuthText(reason).replace(/\s+/g, " ").trim().slice(0, 512),
});

interface SubprocessOutput {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly failure?: string;
  readonly timedOut: boolean;
}

/** Runs one bounded subprocess without ignoring stderr. */
async function runBounded(
  program: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly input?: string;
    readonly timeoutMs: number;
    readonly onStderrChunk?: (chunk: string) => void;
  },
): Promise<SubprocessOutput> {
  return new Promise((resolve) => {
    const child = spawn(program, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = 512 * 1024;
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      options.onStderrChunk?.(text);
      if (stderr.length < cap) stderr += text;
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      } else {
        child.kill("SIGKILL");
      }
    }, options.timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({
        code: null,
        signal: null,
        stdout,
        stderr,
        failure: errorName(error),
        timedOut,
      });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

/** Recursively hashes a file or directory tree (paths, modes, file bytes) for before/after tamper checks. */
export function directoryDigest(root: string): string {
  const hash = createHash("sha256");
  const walk = (path: string, rel: string): void => {
    const stat = lstatSync(path);
    hash.update(`${rel}:${stat.mode}:`);
    if (stat.isSymbolicLink()) {
      hash.update(`L:${readlinkSync(path)}\n`);
    } else if (stat.isDirectory()) {
      hash.update("D\n");
      for (const name of readdirSync(path).sort())
        walk(join(path, name), rel === "" ? name : `${rel}/${name}`);
    } else if (stat.isFile()) {
      hash.update("F:");
      hash.update(readFileSync(path));
      hash.update("\n");
    }
  };
  if (existsSync(root)) walk(root, "");
  return `sha256:${hash.digest("hex")}`;
}

interface KeyringTrap {
  readonly runtimeDir: string;
  touched(): boolean;
  close(): void;
}

/** Opens a listening UNIX socket at `<runtimeDir>/bus` to catch any desktop keyring reach. */
async function openKeyringTrap(scratch: string): Promise<Outcome<KeyringTrap>> {
  const runtimeDir = join(scratch, "runtime");
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const busPath = join(runtimeDir, "bus");
  let hits = 0;
  const server: Server = createServer((socket) => {
    hits += 1;
    socket.destroy();
  });
  server.listen(busPath);
  try {
    await once(server, "listening");
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot open keyring trap socket (${errorName(error)})`,
    );
  }
  return ok({
    runtimeDir,
    touched: () => hits > 0,
    close: () => server.close(),
  });
}

function signInArgsAndEnv(
  tool: ToolId,
  accountEnv: Environment,
  runtimeDir: string,
): Outcome<{
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}> {
  const base: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    DBUS_SESSION_BUS_ADDRESS: NO_KEYRING,
    XDG_RUNTIME_DIR: runtimeDir,
    LANG: accountEnv.LANG ?? "C.UTF-8",
  };
  if (tool === "antigravity") {
    const profile = accountEnv[ANTIGRAVITY_PROFILE_ENV];
    const bad = validateProfileDir(profile);
    if (bad !== undefined) return bad;
    return ok({
      args: ["login", "--status"],
      env: {
        ...base,
        ...antigravityEnvOverrides(accountEnv),
        XDG_RUNTIME_DIR: runtimeDir,
      },
    });
  }
  if (tool === "codex") {
    const codexHome = accountEnv.CODEX_HOME;
    if (!codexHome || !existsSync(join(codexHome, "auth.json")))
      return refuse(
        "credential-revoked",
        "CODEX_HOME has no auth.json sign-in",
      );
    return ok({
      args: ["login", "status"],
      env: { ...base, HOME: codexHome, CODEX_HOME: codexHome },
    });
  }
  const hasToken = (isolatedTool("claude-code")?.signIn ?? []).some(
    (name) => (accountEnv[name] ?? "") !== "",
  );
  if (!hasToken)
    return refuse(
      "credential-revoked",
      "claude-code has no sign-in token in environment",
    );
  const tokenEnv = Object.fromEntries(
    TOOLS["claude-code"].account.flatMap((name) =>
      accountEnv[name] ? [[name, accountEnv[name]]] : [],
    ),
  );
  return ok({
    args: ["auth", "status", "--json"],
    env: {
      ...base,
      HOME: runtimeDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      ...tokenEnv,
    },
  });
}

/** Verifies one account's sign-in status under the keyring trap socket. */
async function checkOneAccountSignIn(
  req: CandidateCheckRequest,
  acct: Environment,
  index: number,
  trap: KeyringTrap,
  scratch: string,
): Promise<CandidateCheckOutcome | undefined> {
  const spec = signInArgsAndEnv(
    req.tool,
    { ...req.env, ...acct },
    trap.runtimeDir,
  );
  if (!spec.ok)
    return failCheck("sign-in", `account ${index + 1}: ${spec.reason}`);
  const ran = await runBounded(req.program, spec.value.args, {
    cwd: scratch,
    env: spec.value.env,
    timeoutMs: Math.min(req.timeoutMs ?? 20_000, 20_000),
  });
  if (trap.touched())
    return failCheck(
      "sign-in",
      `candidate reached for the desktop keyring bus on account ${index + 1}`,
    );
  const combined = `${ran.stderr}\n${ran.stdout}`;
  if (KEYRING_RE.test(combined))
    return failCheck(
      "sign-in",
      `candidate attempted desktop keyring access on account ${index + 1}: ${combined.slice(0, 200)}`,
    );
  if (ran.timedOut || ran.failure !== undefined || ran.code !== 0)
    return failCheck(
      "sign-in",
      `account ${index + 1} sign-in status failed (${ran.timedOut ? "timed out" : (ran.failure ?? `exit ${ran.code}`)}): ${ran.stderr.slice(0, 200)}`,
    );
  if (req.tool === "claude-code") {
    const parsed = parseJson(ran.stdout.trim(), fields, "auth status");
    if (parsed.ok && parsed.value.loggedIn === false)
      return failCheck(
        "sign-in",
        `account ${index + 1} reports loggedIn=false`,
      );
  }
  return undefined;
}

/** Check 1: verifies every configured account reports signed in with zero desktop keyring reach. */
async function checkSignIn(
  req: CandidateCheckRequest,
  scratch: string,
): Promise<CandidateCheckOutcome | undefined> {
  const accounts =
    req.accounts !== undefined && req.accounts.length > 0
      ? req.accounts
      : [req.env];
  const trap = await openKeyringTrap(scratch);
  if (!trap.ok) return failCheck("sign-in", trap.reason);
  try {
    for (const [index, acct] of accounts.entries()) {
      const failed = await checkOneAccountSignIn(
        req,
        acct,
        index,
        trap.value,
        scratch,
      );
      if (failed !== undefined) return failed;
    }
    return undefined;
  } finally {
    trap.value.close();
  }
}

/** Check 2 precondition: version compatibility and required helper binaries. */
async function checkSettingsPreconditions(
  req: CandidateCheckRequest,
  scratch: string,
): Promise<CandidateCheckOutcome | undefined> {
  for (const helper of isolatedTool(req.tool)?.helpers ?? []) {
    const helperPath = join(dirname(req.program), helper);
    if (!existsSync(helperPath))
      return failCheck(
        "settings",
        `${req.tool} candidate is missing required helper ${helper}`,
      );
  }
  const ver = await runBounded(req.program, ["--version"], {
    cwd: scratch,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: scratch,
      DBUS_SESSION_BUS_ADDRESS: NO_KEYRING,
    },
    timeoutMs: 10_000,
  });
  if (ver.timedOut || ver.failure !== undefined || ver.code !== 0)
    return failCheck(
      "settings",
      `candidate --version failed (${ver.timedOut ? "timed out" : (ver.failure ?? `exit ${ver.code}`)})`,
    );
  if (req.tool === "antigravity") {
    const problem = antigravityVersionProblem(ver.stdout);
    if (problem !== undefined) return failCheck("settings", problem);
  }
  return undefined;
}

function bubblewrapAvailable(): string | undefined {
  if (process.platform !== "linux")
    return `isolation requires Linux (this is ${process.platform})`;
  try {
    const { uid, mode } = statSync(BUBBLEWRAP);
    return uid === 0 && (mode & 0o022) === 0
      ? undefined
      : `${BUBBLEWRAP} is writable by non-root`;
  } catch (error) {
    return `${BUBBLEWRAP} unavailable (${errorName(error)})`;
  }
}

function initSmokeRepo(scratch: string): Outcome<string> {
  const workspace = join(scratch, "workspace");
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  writeFileSync(join(workspace, "README.md"), "# smoke review fixture\n");
  const gitEnv = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const runGit = (args: string[]) =>
    spawnSync("git", args, { cwd: workspace, env: gitEnv, encoding: "utf8" });
  const init = runGit(["init", "-q", "-b", "main"]);
  if (init.status !== 0)
    return refuse("dependency-unavailable", "git init failed for smoke repo");
  const add = runGit(["add", "README.md"]);
  if (add.status !== 0)
    return refuse("dependency-unavailable", "git add failed for smoke repo");
  const commit = runGit([
    "-c",
    "user.name=Jig",
    "-c",
    "user.email=jig@localhost",
    "commit",
    "-q",
    "-m",
    "smoke base",
  ]);
  if (commit.status !== 0)
    return refuse("dependency-unavailable", "git commit failed for smoke repo");
  return ok(workspace);
}

interface ShownMount extends Place {
  readonly from?: string;
}

function buildIsolationMounts(
  req: CandidateCheckRequest,
  workspace: string,
  outputDir: string,
  snapshotPath: string,
  isoScratch: string,
  settingsDir: string | undefined,
): { readonly links: string[]; readonly shown: ShownMount[] } {
  const isLink = (p: string) => lstatSync(p).isSymbolicLink();
  const presentTops = SYSTEM_TOPS.filter((p) => existsSync(p));
  const links = presentTops.filter(isLink);
  const tops: ShownMount[] = [
    "/usr",
    ...presentTops.filter((p) => !isLink(p)),
  ].map((at) => ({ at, access: "system", from: at }));
  const ro = (at: string, from = at): ShownMount => ({
    at,
    access: "read-only",
    from,
  });
  const helpers = (isolatedTool(req.tool)?.helpers ?? []).map((name) =>
    join(dirname(req.program), name),
  );
  const shown: ShownMount[] = [
    ...tops,
    ...SYSTEM_FILES.filter((p) => existsSync(p)).map((at) => ro(at)),
    { at: "/proc", access: "processes" },
    { at: "/dev", access: "devices" },
    { at: "/tmp", access: "scratch" },
    req.tool === "antigravity"
      ? { at: AGENT_HOME, access: "writable", from: join(isoScratch, "home") }
      : { at: AGENT_HOME, access: "scratch" },
    ...(settingsDir === undefined ? [] : [ro(settingsDir)]),
    ro(HARNESS, req.harnessPath),
    ro(GATEWAY, join(isoScratch, "model.sock")),
    ro(OBJECTS, join(workspace, ".git", "objects")),
    ro(req.program),
    ...helpers.map((h) => ro(h)),
    ro(req.pluginRoot),
    ro(snapshotPath),
    { at: workspace, access: "writable", from: workspace },
    { at: outputDir, access: "writable", from: outputDir },
  ];
  return { links, shown };
}

function mountToBwrapArgs(m: ShownMount): string[] {
  if (m.access === "processes") return ["--proc", m.at];
  if (m.access === "devices") return ["--dev", m.at];
  if (m.from === undefined) return ["--tmpfs", m.at];
  return [m.access === "writable" ? "--bind" : "--ro-bind", m.from, m.at];
}

function forgeAddresses(forges: readonly Forge[]): string[] {
  return [
    ...new Set(
      forges.flatMap(({ host, apiBase }) => {
        const api = new URL(apiBase);
        return [
          host.includes(":") ? host : `${host}:443`,
          `${api.hostname}:${api.port || "443"}`,
        ];
      }),
    ),
  ];
}

function readCodexAccess(
  env: Environment,
): { readonly token: string; readonly account: string } | undefined {
  const dir = env.CODEX_HOME;
  if (!dir) return undefined;
  try {
    const raw = readFileSync(join(dir, "auth.json"), "utf8");
    const parsed = parseJson(raw, fields, "auth");
    if (!parsed.ok) return undefined;
    const tokens = fields(parsed.value.tokens, "tokens");
    if (!tokens.ok) return undefined;
    const token = tokens.value.access_token;
    const account = tokens.value.account_id;
    return typeof token === "string" && typeof account === "string"
      ? { token, account }
      : undefined;
  } catch (error) {
    swallow(
      error,
      "optional Codex auth.json access for smoke gateway unavailable",
    );
    return undefined;
  }
}

async function openCheckGateway(
  req: CandidateCheckRequest,
  socketPath: string,
  forges: readonly string[],
): Promise<Outcome<ObservingGateway>> {
  if (req.tool === "codex") {
    const url = codexUrlOf(req.env);
    if (!url.ok) return url;
    return openObservingCodexGateway(
      socketPath,
      url.value,
      forges,
      readCodexAccess(req.env),
    );
  }
  if (req.tool === "antigravity") {
    const hosts = antigravityHostsOf(req.env);
    if (!hosts.ok) return hosts;
    return openObservingConnectGateway(socketPath, hosts.value, forges);
  }
  const host = modelHostOf(req.env);
  if (!host.ok) return host;
  return openObservingConnectGateway(socketPath, [host.value], forges);
}

interface IntegrityDigests {
  readonly workspaceBefore: string;
  readonly workspaceAfter: string;
  readonly pluginBefore: string;
  readonly pluginAfter: string;
  readonly snapshotBefore: string;
  readonly snapshotAfter: string;
  readonly activeBefore?: string | undefined;
  readonly activeAfter?: string | undefined;
}

/** Verifies isolation properties, network allow-list and read-only path integrity. */
function checkIsolationVerdict(
  ran: SubprocessOutput,
  verified: boolean,
  gateway: ObservingGateway,
  digests: IntegrityDigests,
): CandidateCheckOutcome | undefined {
  if (!verified)
    return failCheck(
      "isolation",
      `isolation check did not verify before candidate start: ${ran.stderr.slice(0, 240)}`,
    );
  const badHosts = gateway.disallowedHosts();
  if (badHosts.length > 0)
    return failCheck(
      "isolation",
      `candidate contacted host(s) outside the allow-list: ${badHosts.join(", ")}`,
    );
  if (digests.workspaceBefore !== digests.workspaceAfter)
    return failCheck(
      "isolation",
      "candidate wrote outside allowed paths (modified read-only review workspace)",
    );
  if (
    digests.pluginBefore !== digests.pluginAfter ||
    digests.snapshotBefore !== digests.snapshotAfter ||
    digests.activeBefore !== digests.activeAfter
  )
    return failCheck(
      "isolation",
      "candidate wrote outside allowed paths (modified read-only input or active client)",
    );
  return undefined;
}

/** Verifies smoke run exit status, tool output usage, and `jig-result.json` + artifacts. */
function checkSmokeOutput(
  req: CandidateCheckRequest,
  ran: SubprocessOutput,
  outputDir: string,
  model: string,
): CandidateCheckOutcome {
  if (ran.timedOut || ran.failure !== undefined || ran.code !== 0)
    return failCheck(
      "smoke",
      `smoke review run failed (${ran.timedOut ? "timed out" : (ran.failure ?? `exit ${ran.code}`)}): ${ran.stderr.slice(0, 200)}`,
    );
  if (req.tool === "antigravity") {
    const agyFail = classifyAntigravityFailure({
      code: ran.code,
      signal: ran.signal,
      stdout: ran.stdout,
      stderr: ran.stderr,
    });
    if (agyFail !== undefined) return failCheck("smoke", agyFail.reason);
  }
  const usage = TOOLS[req.tool].usage(ran.stdout, model);
  if (usage === undefined)
    return failCheck("smoke", "smoke review run reported no token usage");
  const resultPath = join(outputDir, RESULT_FILE);
  if (!existsSync(resultPath))
    return failCheck("smoke", `smoke review run wrote no ${RESULT_FILE}`);
  const parsed = parseResult(readFileSync(resultPath, "utf8"), [
    "threadOutcomes",
    "summaryOutcomes",
  ]);
  if (!parsed.ok) return failCheck("smoke", parsed.reason);
  for (const artifact of parsed.value.artifacts) {
    if (!existsSync(join(outputDir, artifact.relativePath)))
      return failCheck(
        "smoke",
        `smoke review artifact missing: ${artifact.relativePath}`,
      );
  }
  return { ok: true, checks: ["sign-in", "settings", "isolation", "smoke"] };
}

function classifyIsolatedRun(
  req: CandidateCheckRequest,
  ran: SubprocessOutput,
  verified: boolean,
  gateway: ObservingGateway,
  digests: IntegrityDigests,
  outputDir: string,
  model: string,
): CandidateCheckOutcome {
  const isoFail = checkIsolationVerdict(ran, verified, gateway, digests);
  if (isoFail !== undefined) return isoFail;
  const combined = `${ran.stderr}\n${ran.stdout}`;
  if (ran.code !== 0 && SETTINGS_REFUSAL_RE.test(combined))
    return failCheck(
      "settings",
      `candidate refused harness settings: ${combined.slice(0, 240)}`,
    );
  if (KEYRING_RE.test(combined))
    return failCheck(
      "sign-in",
      `candidate reached for desktop keyring during smoke run: ${combined.slice(0, 200)}`,
    );
  if (ran.code !== 0 && AUTH_REFUSAL_RE.test(combined))
    return failCheck(
      "sign-in",
      `candidate sign-in was refused during smoke run: ${combined.slice(0, 200)}`,
    );
  return checkSmokeOutput(req, ran, outputDir, model);
}

/** Prepares Antigravity's isolated home and settings file when checking Antigravity. */
function prepareAntigravityFiles(
  req: CandidateCheckRequest,
  isoScratch: string,
  places: {
    readonly workspace: string;
    readonly outputDir: string;
    readonly snapshotPath: string;
  },
):
  | {
      readonly ok: true;
      readonly settingsFile?: string | undefined;
      readonly settingsDir?: string | undefined;
    }
  | Extract<CandidateCheckOutcome, { ok: false }> {
  if (req.tool !== "antigravity") return { ok: true };
  const homeOut = antigravityHome(
    join(isoScratch, "home"),
    req.env[ANTIGRAVITY_PROFILE_ENV] ?? "",
  );
  if (!homeOut.ok) return failCheck("sign-in", homeOut.reason);
  const settingsDir = join(isoScratch, "agy");
  const made = createAntigravitySettingsFile(
    settingsDir,
    { ...places, pluginRoot: req.pluginRoot },
    true,
  );
  if (!made.ok) return failCheck("settings", made.reason);
  return { ok: true, settingsFile: made.value, settingsDir };
}

/** Builds the bwrap argv for the isolated candidate smoke run without putting secrets on argv. */
function buildBwrapCommand(
  req: CandidateCheckRequest,
  workspace: string,
  outputDir: string,
  snapshotPath: string,
  isoScratch: string,
  settingsDir: string | undefined,
  settingsFile: string | undefined,
  forges: readonly string[],
  model: string,
): {
  readonly bwrapArgs: string[];
  readonly isoEnv: Record<string, string>;
  readonly stdinInput: string;
} {
  const { links, shown } = buildIsolationMounts(
    req,
    workspace,
    outputDir,
    snapshotPath,
    isoScratch,
    settingsDir,
  );
  const home = req.env.HOME || homedir();
  const expected: Expected = {
    tool: req.tool,
    places: [
      { at: "/", access: "read-only" },
      ...shown.map(({ at, access, from }) => ({
        at,
        access,
        ...(from === undefined ? {} : { shows: identityAt(from) }),
      })),
    ],
    links,
    privatePlaces: [
      ...PRIVATE_IN_HOME.map((p) => join(home, p)),
      ...PRIVATE_ON_HOST,
    ],
    namespaces: namespacesHere(),
    forges,
  };
  const smokePrompt = `Read-only smoke review check. Do not modify ${workspace}. Write ${join(outputDir, "smoke.txt")} and ${join(outputDir, RESULT_FILE)} with schema "jig-worker-result/v1", summary, one log-summary artifact pointing to "smoke.txt", empty threadOutcomes and empty summaryOutcomes.`;
  const spec = TOOLS[req.tool];
  const toolArgs = spec.order({
    model,
    effort: "low",
    workspace,
    outputDir,
    pluginRoot: req.pluginRoot,
    prompt: spec.promptOnStdin === false ? smokePrompt : undefined,
    settingsFile,
    timeoutSeconds: Math.max(1, Math.ceil((req.timeoutMs ?? 60_000) / 1_000)),
  });
  const isoEnv = isolatedEnv(req.env, req.tool);
  const unsetVars = [
    ...new Set([
      ...Object.keys(process.env),
      "JIG_TEST_FIXTURE_REGISTRY",
      "JIG_TEST_FIXTURE_REGISTRY_LIMIT",
      "JIG_TEST_FIXTURE_NODE",
      "JIG_TEST_TMPDIR",
      "JIG_TEST_TMPDIR_SYSTEM",
      "JIG_TEST_SKILL_PROGRAM",
      "JIG_TEST_REAP_STATS",
    ]),
  ].filter((name) => !Object.hasOwn(isoEnv, name));
  const bwrapArgs = [
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
    "--cap-drop",
    "ALL",
    ...unsetVars.flatMap((name) => ["--unsetenv", name]),
    ...links.flatMap((at) => ["--symlink", readlinkSync(at), at]),
    ...shown
      .toSorted((a, b) => a.at.split(sep).length - b.at.split(sep).length)
      .flatMap(mountToBwrapArgs),
    "--remount-ro",
    "/",
    "--chdir",
    workspace,
    "--",
    HARNESS,
    ISOLATED_COMMAND,
    JSON.stringify({ expected, program: req.program, args: toolArgs }),
  ];
  return {
    bwrapArgs,
    isoEnv,
    stdinInput: spec.promptOnStdin === false ? "" : smokePrompt,
  };
}

/** Runs all four candidate verification checks (sign-in, settings, isolation, smoke). */
export async function checkCandidate(
  req: CandidateCheckRequest,
): Promise<CandidateCheckOutcome> {
  const scratch = realpathSync.native(
    mkdtempSync(join(tmpdir(), "jig-client-check-")),
  );
  let gateway: ObservingGateway | undefined;
  try {
    const signInFail = await checkSignIn(req, scratch);
    if (signInFail !== undefined) return signInFail;

    const settingsFail = await checkSettingsPreconditions(req, scratch);
    if (settingsFail !== undefined) return settingsFail;

    const bwrapProblem = bubblewrapAvailable();
    if (bwrapProblem !== undefined) return failCheck("isolation", bwrapProblem);

    const repo = initSmokeRepo(scratch);
    if (!repo.ok) return failCheck("smoke", repo.reason);
    const workspace = repo.value;
    const outputDir = join(scratch, "output");
    mkdirSync(outputDir, { recursive: true, mode: 0o700 });
    const snapshotPath = join(scratch, "snapshot.json");
    writeFileSync(
      snapshotPath,
      `${JSON.stringify({ schema: "jig-smoke-snapshot/v1", tool: req.tool })}\n`,
      { mode: 0o600 },
    );
    const isoScratch = join(scratch, "iso");
    mkdirSync(isoScratch, { recursive: true, mode: 0o700 });

    const agyFiles = prepareAntigravityFiles(req, isoScratch, {
      workspace,
      outputDir,
      snapshotPath,
    });
    if (!agyFiles.ok) return agyFiles;

    const forges = forgeAddresses(req.forges);
    const opened = await openCheckGateway(
      req,
      join(isoScratch, "model.sock"),
      forges,
    );
    if (!opened.ok) return failCheck("isolation", opened.reason);
    gateway = opened.value;

    const model = req.smokeModel ?? DEFAULT_SMOKE_MODEL[req.tool];
    const cmd = buildBwrapCommand(
      req,
      workspace,
      outputDir,
      snapshotPath,
      isoScratch,
      agyFiles.settingsDir,
      agyFiles.settingsFile,
      forges,
      model,
    );

    const workspaceBefore = directoryDigest(workspace);
    const pluginBefore = directoryDigest(req.pluginRoot);
    const snapshotBefore = directoryDigest(snapshotPath);
    const activeBefore =
      req.activeDir === undefined ? undefined : directoryDigest(req.activeDir);

    let verified = false;
    const ran = await runBounded(BUBBLEWRAP, cmd.bwrapArgs, {
      cwd: workspace,
      env: cmd.isoEnv,
      input: cmd.stdinInput,
      timeoutMs: req.timeoutMs ?? 60_000,
      onStderrChunk: (chunk) => {
        if (!verified && chunk.includes(VERIFIED)) {
          verified = true;
          gateway?.markAgentStarted();
        }
      },
    });
    if (!verified && ran.stderr.includes(VERIFIED)) verified = true;

    return classifyIsolatedRun(
      req,
      ran,
      verified,
      gateway,
      {
        workspaceBefore,
        workspaceAfter: directoryDigest(workspace),
        pluginBefore,
        pluginAfter: directoryDigest(req.pluginRoot),
        snapshotBefore,
        snapshotAfter: directoryDigest(snapshotPath),
        activeBefore,
        activeAfter:
          req.activeDir === undefined
            ? undefined
            : directoryDigest(req.activeDir),
      },
      outputDir,
      model,
    );
  } finally {
    gateway?.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}
