// Scope: bubblewrap sandbox primitives, bounded subprocess execution,
// recursive file-tree integrity digests, and the D-Bus keyring trap socket
// shared by all four candidate client verification checks.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { AGENT_HOME } from "../agent-env.ts";
import { GATEWAY_CERTIFICATE } from "../antigravity.ts";
import { certificateIn } from "../held-hosts.ts";
import { GATEWAY, HARNESS, OBJECTS, type Place } from "../isolation-check.ts";
import { openTrapSocket } from "../model-gateway.ts";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";
import { isolatedTool, type ToolId } from "../tools.ts";
import { isCodexTool } from "./types.ts";

export const BUBBLEWRAP = "/usr/bin/bwrap";
const SYSTEM_BIN_DIRS = ["/usr/bin", "/bin", "/usr/local/bin"] as const;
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

export interface SubprocessOutput {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly failure?: string;
  readonly timedOut: boolean;
}

export interface ShownMount extends Place {
  readonly from?: string;
}

/** `text` with every one of `secrets` blanked. */
export const withoutSecrets = (
  text: string,
  secrets: readonly string[] = [],
): string =>
  secrets.reduce(
    (held, secret) => held.replaceAll(secret, "[redacted-sign-in]"),
    text,
  );

/** Runs one bounded subprocess without ignoring stderr. */
export async function runBounded(
  program: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly input?: string;
    readonly timeoutMs: number;
    readonly onStderrChunk?: (chunk: string) => void;
    /** What the returned output must not hold. */
    readonly secrets?: readonly string[] | undefined;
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
      if (stderr.length < cap) stderr += text;
      options.onStderrChunk?.(stderr);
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
    const said = () => ({
      stdout: withoutSecrets(stdout, options.secrets),
      stderr: withoutSecrets(stderr, options.secrets),
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({
        code: null,
        signal: null,
        ...said(),
        failure: errorName(error),
        timedOut,
      });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, ...said(), timedOut });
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

export interface KeyringTrap {
  readonly runtimeDir: string;
  touched(): boolean;
  close(): void;
}

/** Opens a listening UNIX socket at `<runtimeDir>/bus` to catch any desktop keyring reach. */
export async function openKeyringTrap(
  scratch: string,
): Promise<Outcome<KeyringTrap>> {
  const runtimeDir = join(scratch, "runtime");
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const busPath = join(runtimeDir, "bus");
  let hits = 0;
  const opened = await openTrapSocket(busPath, () => {
    hits += 1;
  });
  if (!opened.ok)
    return refuse(
      "dependency-unavailable",
      `cannot open keyring trap socket (${opened.reason})`,
    );
  return ok({
    runtimeDir,
    touched: () => hits > 0,
    close: opened.value,
  });
}

export function unsetEnvArgs(allowed: Record<string, string>): string[] {
  const names = [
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
  ].filter((name) => !Object.hasOwn(allowed, name));
  return names.flatMap((name) => ["--unsetenv", name]);
}

export function mountToBwrapArgs(m: ShownMount): string[] {
  if (m.access === "processes") return ["--proc", m.at];
  if (m.access === "devices") return ["--dev", m.at];
  if (m.from === undefined) return ["--tmpfs", m.at];
  return [m.access === "writable" ? "--bind" : "--ro-bind", m.from, m.at];
}

/** Builds the common read-only system, device, /tmp and executable mounts for a sandboxed tool. */
function baseSandboxMounts(
  tool: ToolId,
  program: string,
  requireExistingHelpers: boolean,
): { readonly links: string[]; readonly base: ShownMount[] } {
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
  const helpers = (isolatedTool(tool)?.helpers ?? [])
    .map((name) => join(dirname(program), name))
    .filter((p) => !requireExistingHelpers || existsSync(p));
  const base: ShownMount[] = [
    ...tops,
    ...SYSTEM_FILES.filter((p) => existsSync(p)).map((at) => ro(at)),
    { at: "/proc", access: "processes" },
    { at: "/dev", access: "devices" },
    { at: "/tmp", access: "scratch" },
    ro(program),
    ...helpers.map((h) => ro(h)),
  ];
  return { links, base };
}

/** Runs `program` inside an unprivileged, network-isolated bubblewrap sandbox. */
export function runCandidateSandboxed(
  tool: ToolId,
  program: string,
  args: readonly string[],
  options: {
    readonly env: Record<string, string>;
    readonly extraMounts?: readonly ShownMount[] | undefined;
    readonly timeoutMs: number;
    readonly secrets?: readonly string[] | undefined;
  },
): Promise<SubprocessOutput> {
  const { links, base } = baseSandboxMounts(tool, program, true);
  const mounts: ShownMount[] = [...base, ...(options.extraMounts ?? [])];
  const bwrapArgs = [
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
    "--cap-drop",
    "ALL",
    ...unsetEnvArgs(options.env),
    ...links.flatMap((at) => ["--symlink", readlinkSync(at), at]),
    ...mounts
      .toSorted((a, b) => a.at.split(sep).length - b.at.split(sep).length)
      .flatMap(mountToBwrapArgs),
    "--remount-ro",
    "/",
    "--chdir",
    "/tmp",
    "--",
    program,
    ...args,
  ];
  return runBounded(BUBBLEWRAP, bwrapArgs, {
    cwd: "/tmp",
    env: options.env,
    timeoutMs: options.timeoutMs,
    secrets: options.secrets,
  });
}

export function bubblewrapAvailable(): string | undefined {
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

function resolveGitBin(): string | undefined {
  for (const dir of SYSTEM_BIN_DIRS) {
    const candidate = join(dir, "git");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function initSmokeRepo(scratch: string): Outcome<string> {
  const gitBin = resolveGitBin();
  if (gitBin === undefined)
    return refuse("dependency-unavailable", "git executable not found");
  const workspace = join(scratch, "workspace");
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  writeFileSync(join(workspace, "README.md"), "# smoke review fixture\n");
  const gitEnv = {
    PATH: "/usr/bin:/bin",
    HOME: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const runGit = (args: string[]) =>
    spawnSync(gitBin, args, { cwd: workspace, env: gitEnv, encoding: "utf8" });
  const init = runGit(["init", "-q", "-b", "main"]);
  if (init.status !== 0)
    return refuse("dependency-unavailable", "git init failed for smoke repo");
  // A commit starts maintenance in the background, which would change the
  // repository between the digests taken before and after the candidate ran.
  const quiet = runGit(["config", "maintenance.auto", "false"]);
  if (quiet.status !== 0)
    return refuse("dependency-unavailable", "git config failed for smoke repo");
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

export function buildIsolationMounts(
  tool: ToolId,
  program: string,
  pluginRoot: string,
  harnessPath: string,
  workspace: string,
  outputDir: string,
  snapshotPath: string,
  isoScratch: string,
  settingsDir: string | undefined,
): { readonly links: string[]; readonly shown: ShownMount[] } {
  const { links, base } = baseSandboxMounts(tool, program, false);
  const ro = (at: string, from = at): ShownMount => ({
    at,
    access: "read-only",
    from,
  });
  const shown: ShownMount[] = [
    ...base,
    tool === "antigravity"
      ? { at: AGENT_HOME, access: "writable", from: join(isoScratch, "home") }
      : { at: AGENT_HOME, access: "scratch" },
    ...(settingsDir === undefined ? [] : [ro(settingsDir)]),
    ...(isCodexTool(tool)
      ? []
      : [ro(GATEWAY_CERTIFICATE, certificateIn(isoScratch))]),
    ro(HARNESS, harnessPath),
    ro(GATEWAY, join(isoScratch, "model.sock")),
    ro(OBJECTS, join(workspace, ".git", "objects")),
    ro(pluginRoot),
    ro(snapshotPath),
    { at: workspace, access: "writable", from: workspace },
    { at: outputDir, access: "writable", from: outputDir },
  ];
  return { links, shown };
}
