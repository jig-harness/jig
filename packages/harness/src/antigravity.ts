// Scope: native Antigravity CLI (`agy`) runtime guards, the settings of one
// run, async cancellable version and native sign-in probes, the home an
// isolated run gets, JSON/stream-json output and usage parsing, stop
// classification, and raw OAuth redaction for the standalone harness. Only the
// pinned `agy` program reads its own sign-in: the harness moves the file that
// holds it as a whole and never opens it.
import childProcess, { type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { AgentEnd } from "./agent.ts";
import type { Inbox } from "./inbox.ts";
import { overlaps } from "./paths.ts";
import {
  errorName,
  incompatible,
  limitReached,
  ok,
  type Outcome,
  type Refusal,
  refuse,
  unavailableTool,
} from "./refusal.ts";
import { type Fields, fields, type Parsed, parseJson, whole } from "./shape.ts";
import { type Checkpoint, now } from "./time.ts";
import type { Ending } from "./watch.ts";

/** Minimum Antigravity CLI release with `login --status`, `usage --json`, `--json-schema` hardening, and POSIX env permission hardening. */
export const ANTIGRAVITY_MIN_VERSION = "1.5.30";

/**
 * The runner's own sign-in: a private directory that `agy login` was run in
 * as its home, used by nobody else. The dispatcher names it for the runner it
 * starts, as it names `CODEX_HOME` for Codex.
 */
export const ANTIGRAVITY_PROFILE_ENV = "JIG_ANTIGRAVITY_HOME";

/** Where the native client keeps its sign-in, below its home. */
export const ANTIGRAVITY_SIGN_IN =
  ".gemini/antigravity-cli/antigravity-oauth-token";

/** The hosts an isolated run may reach, as `host:port` separated by commas; Google's own when unset. */
export const ANTIGRAVITY_HOSTS_ENV = "JIG_ANTIGRAVITY_HOSTS";

/** Where an isolated run finds the certificate it trusts for the hosts the gateway answers for (held-hosts.ts). */
export const GATEWAY_CERTIFICATE = "/run/jig/gateway.pem";

/** The model's service and the renewal of the sign-in. Telemetry and the updater are not among them. */
const GOOGLE_HOSTS = [
  "cloudcode-pa.googleapis.com:443",
  // Asked first by agy 1.6.0 and 1.6.1, which end without it.
  "daily-cloudcode-pa.googleapis.com:443",
  "oauth2.googleapis.com:443",
];
export const HOST_PORT =
  /^(?<host>[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?):(?<port>[1-9][0-9]{0,4})$/;

/**
 * Why a run ended, said so that a person can act on it, when `reason` names a
 * host the isolation refused. The client itself says no more than "Forbidden",
 * which reads as if Google had answered.
 */
export function refusedHostRefusal(
  refusedHosts: readonly string[],
  { reason }: Refusal,
): Refusal | undefined {
  // Go says of a proxy that refuses only its status: `Get "https://host/": Forbidden`.
  const named = refusedHosts.find((one) => {
    const host = one.slice(0, one.lastIndexOf(":")).replaceAll(".", "\\.");
    return new RegExp(
      `(?<![\\w.-])${host}(?![\\w-]|\\.\\w).*\\bForbidden\\b`,
      "s",
    ).test(reason);
  });
  return named === undefined
    ? undefined
    : refuse(
        "dependency-unavailable",
        `the harness's isolation, not Google, refused antigravity the address ${named}, which is not one of those an agent may reach: ${reason}`,
      );
}

/** The hosts an isolated run of the native client may reach, or why they cannot be read. */
export function antigravityHostsOf(
  env: Readonly<Record<string, string | undefined>>,
): Outcome<readonly { readonly host: string; readonly port: number }[]> {
  const given = env[ANTIGRAVITY_HOSTS_ENV];
  const listed =
    given === undefined || given === "" ? GOOGLE_HOSTS : given.split(",");
  const read = listed.map((one) => HOST_PORT.exec(one.trim())?.groups);
  if (read.some((one) => one === undefined || Number(one.port) > 65_535))
    return refuse(
      "dependency-unavailable",
      `${ANTIGRAVITY_HOSTS_ENV} must list host:port pairs separated by commas`,
    );
  return ok(
    read.flatMap((one) =>
      one === undefined
        ? []
        : [{ host: one.host ?? "", port: Number(one.port) }],
    ),
  );
}

const ANTIGRAVITY_PERMISSION_RE =
  /\b(?:soft-denied|requires approval|permission denied|blocked by deny rule|not allowed by permissions)\b/i;

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_OUTPUT_MAX = 64 << 10;
const TOKENS = whole(0);
const UNSAFE_RULE_PATH_RE = /[()*\p{Cc}]/u;

const held = <T>(parsed: Parsed<T>): T | undefined =>
  parsed.ok ? parsed.value : undefined;

/**
 * The shapes of a Google sign-in's access and renewal tokens. The agent can
 * read its own sign-in, and the harness never opens it, so a file of the
 * agent's that holds one of these is refused as if it held the value.
 */
export const GOOGLE_TOKENS: readonly RegExp[] = [
  /(?<![A-Za-z0-9._-])ya29\.[A-Za-z0-9._-]{20,}/,
  /(?<![A-Za-z0-9._-])1\/\/[A-Za-z0-9._-]{20,}/,
];

/** Scrub raw Google OAuth tokens, JWTs, API keys, and bearer credentials from any diagnostic text. */
export function redactOAuthText(text: string): string {
  return text
    .replace(
      /(?<![A-Za-z0-9._-])ya29\.[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/g,
      "[redacted-oauth]",
    )
    .replace(
      /(?<![A-Za-z0-9._-])1\/\/[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/g,
      "[redacted-oauth]",
    )
    .replace(
      /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/g,
      "[redacted-api-key]",
    )
    .replace(
      /\bBearer\s+(?!\[redacted-[a-z-]+\])[A-Za-z0-9._~+/=-]{8,}(?![A-Za-z0-9._~+/=-])/gi,
      "Bearer [redacted-oauth]",
    )
    .replace(
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/g,
      "[redacted-jwt]",
    )
    .replace(
      /(\\?"(?:access_token|refresh_token|id_token|client_secret|oauth_token)\\?"\s*:\s*\\?")[^"\\]+(\\?")/gi,
      "$1[redacted-oauth]$2",
    )
    .replace(
      /\b((?:access_token|refresh_token|id_token|client_secret|oauth_token)\s*=\s*)(?:"(?!\[redacted-[a-z-]+\]")[^"]*"|'(?!\[redacted-[a-z-]+\]')[^']*'|(?!\[redacted-[a-z-]+\])[^\s"'`,;}\]]+)/gi,
      "$1[redacted-oauth]",
    );
}

/** Whether `model` is an Orchestrator slug that rejects a standalone `--effort` flag. */
export function isAntigravityOrchestrator(model: string): boolean {
  return /^(?:gemini-pro-orchestrator|orchestrator\b)/i.test(model.trim());
}

/**
 * Why an `agy --version` reading is unsupported, or `undefined` when it meets
 * the `>= 1.5.30, < 2.0.0` contract.
 */
export function antigravityVersionProblem(output: string): string | undefined {
  const match =
    /\bv?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\b/.exec(
      output,
    );
  if (match === null)
    return `could not read an Antigravity CLI version (requires >= ${ANTIGRAVITY_MIN_VERSION}, < 2.0.0)`;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const pre = match[4];
  const [minMajor = 1, minMinor = 5, minPatch = 30] =
    ANTIGRAVITY_MIN_VERSION.split(".").map(Number);
  if (
    major < minMajor ||
    (major === minMajor && minor < minMinor) ||
    (major === minMajor &&
      minor === minMinor &&
      (patch < minPatch || (patch === minPatch && pre !== undefined)))
  )
    return `Antigravity CLI ${major}.${minor}.${patch}${pre === undefined ? "" : `-${pre}`} is below the required ${ANTIGRAVITY_MIN_VERSION}; workload waits until a supported CLI is installed`;
  if (major > minMajor)
    return `Antigravity CLI ${major}.${minor}.${patch} is not a ${minMajor}.x release (requires >= ${ANTIGRAVITY_MIN_VERSION}, < ${minMajor + 1}.0.0)`;
  return undefined;
}

function hasUnsafeRulePathSyntax(path: string): boolean {
  return (
    path === "" ||
    path !== path.trim() ||
    path.endsWith("/") ||
    path.split("/").includes("..") ||
    UNSAFE_RULE_PATH_RE.test(path)
  );
}

/**
 * A session bus nobody listens on. Without one the native client finds the
 * person's own bus and keeps its sign-in in the person's keyring, beside
 * their own; with it, it keeps the sign-in in the file below its home.
 */
export const NO_KEYRING = "unix:path=/dev/null/jig";

/** The runner's directory as the home of the native client's probes outside the isolation, and no keyring. */
export function antigravityEnvOverrides(
  from: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const profile = from[ANTIGRAVITY_PROFILE_ENV];
  if (
    profile === undefined ||
    hasUnsafeRulePathSyntax(profile) ||
    !isAbsolute(profile)
  )
    return {};
  return {
    [ANTIGRAVITY_PROFILE_ENV]: profile,
    DBUS_SESSION_BUS_ADDRESS: NO_KEYRING,
    HOME: profile,
    XDG_CONFIG_HOME: join(profile, "config"),
    XDG_DATA_HOME: join(profile, "data"),
    XDG_STATE_HOME: join(profile, "state"),
    XDG_CACHE_HOME: join(profile, "cache"),
  };
}

function insideGitCheckout(dir: string): boolean {
  let cursor = dir;
  for (;;) {
    if (existsSync(join(cursor, ".git"))) return true;
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

function resolveRealPath(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : path;
}

function profilePathProblem(
  profileDir: string | undefined,
): Refusal | undefined {
  if (profileDir === undefined || profileDir.trim() === "")
    return refuse(
      "authority-unverified",
      `${ANTIGRAVITY_PROFILE_ENV} must name the user's isolated personal profile directory`,
    );
  if (hasUnsafeRulePathSyntax(profileDir))
    return refuse(
      "effect-forbidden",
      `${ANTIGRAVITY_PROFILE_ENV} must not have leading/trailing whitespace, trailing slashes, wildcards, parentheses, or control characters`,
    );
  if (!isAbsolute(profileDir))
    return refuse(
      "effect-forbidden",
      `${ANTIGRAVITY_PROFILE_ENV} must be an absolute path`,
    );
  return undefined;
}

/** Verify the runner's directory is private, owned by this user, free of symlinks at every segment, outside any git checkout, and disjoint from `peers`. */
export function validateProfileDir(
  profileDir: string | undefined,
  peers: readonly string[] = [],
): Refusal | undefined {
  const syntaxProblem = profilePathProblem(profileDir);
  if (syntaxProblem !== undefined || profileDir === undefined)
    return syntaxProblem;
  let stat: ReturnType<typeof lstatSync>;
  let real: string;
  try {
    stat = lstatSync(profileDir);
    real = realpathSync.native(profileDir);
  } catch (error) {
    return refuse(
      "authority-unverified",
      `personal profile cannot be read (${errorName(error)})`,
    );
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || real !== profileDir)
    return refuse(
      "effect-forbidden",
      "personal profile and its ancestors must be real directories, not symlinks",
    );
  const uid = process.getuid?.();
  if (uid === undefined || stat.uid !== uid)
    return refuse(
      "effect-forbidden",
      "personal profile must belong exclusively to the named execution user",
    );
  if ((stat.mode & 0o7077) !== 0)
    return refuse(
      "effect-forbidden",
      "personal profile must be private (0700) without special mode bits and inaccessible to other users",
    );
  if (insideGitCheckout(real))
    return refuse(
      "effect-forbidden",
      "personal profile must sit outside every repository checkout",
    );
  // The person's own home holds the sign-in their own sessions use and renew.
  if (real === resolveRealPath(process.env.HOME || homedir()))
    return refuse(
      "effect-forbidden",
      `${ANTIGRAVITY_PROFILE_ENV} names the person's own home; sign in to a directory of the hub's own`,
    );
  if (peers.map(resolveRealPath).some((peer) => overlaps(real, peer)))
    return refuse(
      "effect-forbidden",
      "personal profile must be disjoint from the workspace, output directory, snapshot, and plugin",
    );
  return undefined;
}

interface ProbeOutcome {
  readonly status: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string | undefined;
  readonly timedOut: boolean;
  readonly ending?: Ending | undefined;
}

function killProbeGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    if (!child.kill("SIGKILL"))
      process.stderr.write("jig: failed to kill antigravity probe process\n");
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (errorName(error) === "ESRCH") return;
    throw error;
  }
}

/** Run one short bounded probe asynchronously, respecting deadlines and incoming cancellation frames. */
async function runProbeAsync(
  program: string,
  args: readonly string[],
  env: Record<string, string>,
  deadlineAtMs: number,
  checkpoint?: Checkpoint,
  inbox?: Inbox,
): Promise<ProbeOutcome> {
  const pre = checkpoint?.();
  if (pre !== undefined)
    return {
      status: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      ending: pre,
    };
  const remaining = deadlineAtMs - now();
  if (remaining <= 0)
    return {
      status: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: true,
      ending: refuse("deadline-passed", "the order's deadline passed"),
    };
  const child = childProcess.spawn(program, [...args], {
    shell: false,
    detached: process.platform !== "win32",
    windowsHide: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    if (stdout.length < PROBE_OUTPUT_MAX)
      stdout += chunk
        .toString("utf8")
        .slice(0, PROBE_OUTPUT_MAX - stdout.length);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < PROBE_OUTPUT_MAX)
      stderr += chunk
        .toString("utf8")
        .slice(0, PROBE_OUTPUT_MAX - stderr.length);
  });
  const childDone = new Promise<
    Omit<ProbeOutcome, "stdout" | "stderr" | "timedOut">
  >((resolve) => {
    child.once("error", (error) =>
      resolve({ status: null, signal: null, error: errorName(error) }),
    );
    child.once("close", (status, signal) => resolve({ status, signal }));
  });
  const timeoutMs = Math.min(PROBE_TIMEOUT_MS, Math.max(1, remaining));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  let settled = false;
  const watchCancel = async (): Promise<Ending | undefined> => {
    if (checkpoint === undefined || inbox === undefined) return undefined;
    while (!settled) {
      const hit = checkpoint();
      if (hit !== undefined) return hit;
      await inbox.arrived();
    }
    return undefined;
  };
  type ProbeRace =
    | {
        readonly kind: "done";
        readonly res: Omit<ProbeOutcome, "stdout" | "stderr" | "timedOut">;
      }
    | { readonly kind: "timeout" }
    | { readonly kind: "ending"; readonly ending: Ending | undefined };
  const racers: Promise<ProbeRace>[] = [
    childDone.then((res) => ({ kind: "done" as const, res })),
    timedOutPromise.then(() => ({ kind: "timeout" as const })),
  ];
  if (checkpoint !== undefined && inbox !== undefined) {
    racers.push(
      watchCancel().then((ending) => ({ kind: "ending" as const, ending })),
    );
  }
  const race = await Promise.race(racers);
  settled = true;
  if (timer !== undefined) clearTimeout(timer);
  if (race.kind === "done")
    return { ...race.res, stdout, stderr, timedOut: false };
  killProbeGroup(child);
  for (const pipe of child.stdio) pipe?.destroy();
  child.unref();
  if (race.kind === "ending" && race.ending !== undefined)
    return {
      status: null,
      signal: null,
      stdout,
      stderr,
      timedOut: false,
      ending: race.ending,
    };
  return { status: null, signal: "SIGKILL", stdout, stderr, timedOut: true };
}

export interface AntigravityPolicyCheck {
  readonly orderKind: string;
  readonly workspace: string;
  readonly outputDir: string;
  readonly snapshotPath: string;
  readonly pluginRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

/** Managed pickups and pull-request rounds use the same local editing and command permissions. */
const ANTIGRAVITY_KINDS = new Set([
  "pickup.execute",
  "review.respond",
  "ci.repair",
  "conflict.resolve",
]);

/** Fast pure/filesystem precondition check (runs before the git checkout scan). */
export function checkAntigravityPolicy(
  check: AntigravityPolicyCheck,
): Refusal | undefined {
  if ((check.platform ?? process.platform) !== "linux")
    return refuse(
      "dependency-unavailable",
      "antigravity managed workloads require an isolated Linux execution host",
    );
  if (!ANTIGRAVITY_KINDS.has(check.orderKind))
    return refuse(
      "outside-scope",
      `antigravity takes pickups and pull-request rounds, not ${check.orderKind}`,
    );
  return validateProfileDir(check.env[ANTIGRAVITY_PROFILE_ENV], [
    check.workspace,
    check.outputDir,
    check.snapshotPath,
    check.pluginRoot,
  ]);
}

function probeDetail(run: ProbeOutcome): string {
  const parts: string[] = [];
  if (run.error !== undefined) parts.push(run.error);
  if (run.signal !== null) parts.push(`signal ${run.signal}`);
  if (run.status !== null) parts.push(`exit ${run.status}`);
  const safeErr = redactOAuthText(run.stderr).replace(/\s+/g, " ").trim();
  if (safeErr !== "") parts.push(safeErr.slice(0, 200));
  return parts.join("; ") || "unknown failure";
}

function probeStartProblem(
  run: ProbeOutcome,
  command: "--version" | "login --status",
  deadlineAtMs: number,
): Refusal | Ending | undefined {
  if (run.ending !== undefined) return run.ending;
  if (run.timedOut) {
    const refusal = refuse(
      "deadline-passed",
      `antigravity ${command} probe timed out (${probeDetail(run)})`,
    );
    return command === "--version" && now() < deadlineAtMs
      ? unavailableTool(refusal)
      : refusal;
  }
  if (run.error !== undefined || run.signal !== null)
    return unavailableTool(
      refuse(
        "dependency-unavailable",
        `antigravity ${command} probe failed to run (${probeDetail(run)})`,
      ),
    );
  return undefined;
}

function classifyVersionProbe(
  run: ProbeOutcome,
  deadlineAtMs: number,
): Refusal | Ending | undefined {
  const start = probeStartProblem(run, "--version", deadlineAtMs);
  if (start !== undefined) return start;
  if (run.status !== 0)
    return unavailableTool(
      incompatible(`antigravity version probe failed (${probeDetail(run)})`),
    );
  const verProblem = antigravityVersionProblem(run.stdout);
  return verProblem === undefined
    ? undefined
    : unavailableTool(incompatible(verProblem));
}

function classifyLoginProbe(
  run: ProbeOutcome,
  deadlineAtMs: number,
): Refusal | Ending | undefined {
  const start = probeStartProblem(run, "login --status", deadlineAtMs);
  if (start !== undefined) return start;
  if (run.status !== 0)
    return refuse(
      "credential-revoked",
      `antigravity native sign-in is missing or expired (${probeDetail(run)}); sign in with \`agy login\` with ${ANTIGRAVITY_PROFILE_ENV}'s directory as the home`,
    );
  return undefined;
}

/** Async version + native sign-in probes honoring deadlines and pending cancellations. */
export async function probeAntigravityCli(args: {
  readonly program: string;
  readonly probeEnv: Record<string, string>;
  readonly deadlineAtMs: number;
  readonly checkpoint?: Checkpoint | undefined;
  readonly inbox?: Inbox | undefined;
}): Promise<Refusal | Ending | undefined> {
  const versionRun = await runProbeAsync(
    args.program,
    ["--version"],
    args.probeEnv,
    args.deadlineAtMs,
    args.checkpoint,
    args.inbox,
  );
  const verFailure = classifyVersionProbe(versionRun, args.deadlineAtMs);
  if (verFailure !== undefined) return verFailure;
  const loginRun = await runProbeAsync(
    args.program,
    ["login", "--status"],
    args.probeEnv,
    args.deadlineAtMs,
    args.checkpoint,
    args.inbox,
  );
  return classifyLoginProbe(loginRun, args.deadlineAtMs);
}

/**
 * Writes the `--settings` file of one isolated run into `dir`, which must not
 * exist yet, and returns the file. A run that only reads may read its places
 * and write its output; one that proposes a change may also edit the
 * workspace and run commands. The isolation is the boundary either way.
 */
export function createAntigravitySettingsFile(
  dir: string,
  places: {
    readonly workspace: string;
    readonly outputDir: string;
    readonly snapshotPath: string;
    readonly pluginRoot: string;
  },
  readOnly: boolean,
): Outcome<string> {
  const checked = [
    ["workspace", places.workspace],
    ["outputDir", places.outputDir],
    ["snapshotPath", places.snapshotPath],
    ["pluginRoot", places.pluginRoot],
  ] as const;
  for (const [label, path] of checked) {
    if (hasUnsafeRulePathSyntax(path) || !isAbsolute(path))
      return refuse(
        "effect-forbidden",
        `unsafe Antigravity permission rule path for ${label}`,
      );
  }
  const reads = [
    places.workspace,
    places.snapshotPath,
    places.pluginRoot,
    places.outputDir,
  ].map((path) => `read_file(${path})`);
  const always = ["mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"];
  const settings = {
    // The values agy 1.6 takes are auto, plan and accept-edits; plan writes no output.
    agentMode: "accept-edits",
    toolPermission: "request-review",
    enableTerminalSandbox: false,
    allowNonWorkspaceAccess: false,
    disableSlashCommands: true,
    modelProvider: "",
    permissions: readOnly
      ? {
          allow: [...reads, `write_file(${places.outputDir})`],
          deny: [
            ...always,
            "command(*)",
            "unsandboxed(*)",
            `write_file(${places.workspace})`,
            `write_file(${places.snapshotPath})`,
            `write_file(${places.pluginRoot})`,
          ],
        }
      : {
          allow: [
            ...reads,
            `write_file(${places.workspace})`,
            `write_file(${places.outputDir})`,
            "command(*)",
            "unsandboxed(*)",
          ],
          deny: [
            ...always,
            `write_file(${places.snapshotPath})`,
            `write_file(${places.pluginRoot})`,
          ],
        },
  };
  try {
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, "settings.json");
    writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, {
      mode: 0o600,
    });
    return ok(file);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `could not write the Antigravity settings (${errorName(error)})`,
    );
  }
}

/** Check the expected sign-in file's metadata without opening it. */
export function antigravitySignInProblem(file: string): Refusal | undefined {
  const expected = `${ANTIGRAVITY_PROFILE_ENV}/${ANTIGRAVITY_SIGN_IN}`;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0)
      return refuse(
        "credential-revoked",
        `the sign-in at ${expected} must be a private file of its own`,
      );
  } catch (error) {
    return refuse(
      "credential-revoked",
      `could not read the sign-in file at ${expected} (${errorName(error)}); run \`agy login\` with the profile directory as the home`,
    );
  }
  return undefined;
}

/**
 * Makes `home`, which must not exist yet, the home of one isolated run: the
 * runner's sign-in file moved in whole, so that the native client finds and
 * renews it there, and nothing else of the runner's directory. The file holds
 * a renewal token that serves again, so runs side by side do not spoil each
 * other's renewal. The attempt's directory, and this copy with it, is removed
 * when the attempt ends (attempts.ts).
 */
export function antigravityHome(
  home: string,
  profileDir: string,
): Outcome<string> {
  const from = join(profileDir, ANTIGRAVITY_SIGN_IN);
  const problem = antigravitySignInProblem(from);
  if (problem !== undefined) return problem;
  try {
    const into = join(home, ANTIGRAVITY_SIGN_IN);
    mkdirSync(dirname(into), { recursive: true, mode: 0o700 });
    copyFileSync(from, into, constants.COPYFILE_EXCL);
    return ok(home);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `the home of the run could not be made (${errorName(error)})`,
    );
  }
}

function streamErrorText(obj: Fields): string | undefined {
  if (typeof obj.error === "string" && obj.error.trim() !== "")
    return obj.error.trim();
  const nested = fields(obj.error, "error");
  return nested.ok &&
    typeof nested.value.message === "string" &&
    nested.value.message.trim() !== ""
    ? nested.value.message.trim()
    : undefined;
}

function unwrapEnvelope(obj: Fields): Fields | "malformed" | undefined {
  if (obj.event === "result") {
    const inner = held(fields(obj.result, "result"));
    return inner ?? "malformed";
  }
  if (obj.event === "error") return undefined;
  return typeof obj.status === "string" ? obj : undefined;
}

interface StreamEnvelope {
  last?: Fields;
  error?: string;
}

/** Folds one NDJSON line into the stream; `false` when the line is malformed. */
function foldLine(line: string, into: StreamEnvelope): boolean {
  const obj = held(parseJson(line, fields, "envelope"));
  if (obj === undefined) return false;
  if (obj.event === "error") {
    const message = streamErrorText(obj);
    if (message !== undefined)
      into.error =
        into.error === undefined ? message : `${into.error} | ${message}`;
    return true;
  }
  const unwrapped = unwrapEnvelope(obj);
  if (unwrapped === "malformed") return false;
  if (unwrapped !== undefined) into.last = unwrapped;
  return true;
}

/** The terminal envelope, which a stream error event never leaves a success. */
function withStreamError(stream: StreamEnvelope): Fields | undefined {
  const { last, error } = stream;
  if (error === undefined) return last;
  if (last === undefined) return { status: "ERROR", error };
  const own = typeof last.error === "string" ? last.error : "";
  return {
    ...last,
    status: last.status === "SUCCESS" ? "ERROR" : last.status,
    error: own === "" ? error : `${own} | ${error}`,
  };
}

function parseNdjsonEnvelope(trimmed: string): Fields | undefined {
  const stream: StreamEnvelope = {};
  for (const rawLine of trimmed.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("{") && !foldLine(line, stream)) return undefined;
  }
  return withStreamError(stream);
}

/** The envelope of a whole-document object, or `undefined` when it is no object. */
function wholeEnvelope(obj: Fields): Fields | undefined {
  if (obj.event === "error") {
    const message = streamErrorText(obj);
    return message === undefined
      ? undefined
      : { status: "ERROR", error: message };
  }
  const unwrapped = unwrapEnvelope(obj);
  return unwrapped === "malformed" ? undefined : unwrapped;
}

/**
 * Parse a whole-document JSON envelope (single-line or pretty-printed) or the
 * terminal NDJSON `result` event from `agy -p --output-format json|stream-json`.
 * Fails closed (`undefined`) if any `{`-prefixed line or `result` event is malformed.
 */
function parseEnvelope(stdout: string): Fields | undefined {
  const trimmed = stdout.trim();
  if (trimmed === "") return undefined;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const wholeObj = held(parseJson(trimmed, fields, "envelope"));
    if (wholeObj !== undefined) return wholeEnvelope(wholeObj);
    if (!trimmed.includes("\n")) return undefined;
  }
  return parseNdjsonEnvelope(trimmed);
}

function nonJsonStdoutLines(stdout: string): string {
  const trimmed = stdout.trim();
  if (
    trimmed.startsWith("{") &&
    trimmed.endsWith("}") &&
    held(parseJson(trimmed, fields, "envelope")) !== undefined
  )
    return "";
  return stdout
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("{"))
    .join("\n")
    .trim();
}

/** Extract token usage from a completed `SUCCESS` Antigravity JSON envelope; leave unavailable counts undefined. */
export function antigravityUsage(
  stdout: string,
  model: string,
):
  | readonly {
      readonly model: string;
      readonly input: number;
      readonly output: number;
      readonly cacheRead?: number | undefined;
      readonly cacheWrite?: number | undefined;
    }[]
  | undefined {
  const env = parseEnvelope(stdout);
  if (env === undefined || env.status !== "SUCCESS") return undefined;
  const usage = held(fields(env.usage, "usage"));
  const input = held(TOKENS(usage?.input_tokens, "input"));
  const output = held(TOKENS(usage?.output_tokens, "output"));
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = held(TOKENS(usage?.cache_read_tokens, "cacheRead"));
  return [{ model, input, output, cacheRead, cacheWrite: undefined }];
}

const AUTH_RE =
  /\b(?:authentication required|not signed in|sign[- ]?in (?:required|expired)|token expired|invalid_grant|unauthenticated|401\b|invalid credentials|please run agy login)\b/i;
const QUOTA_RE =
  /\b(?:429\b|resource_exhausted|quota exhausted|quota exceeded|rate limit(?:ed)?|too many requests|usage limit reached|out of prepaid ai credits|spending limit reached)\b/i;
const TIMEOUT_RE =
  /\b(?:context deadline exceeded|timed? ?out|print[- ]?timeout|canceled|cancelled|interrupted)\b/i;

function classifySignalText(combined: string): Refusal | undefined {
  const safe = redactOAuthText(combined).replace(/\s+/g, " ").trim();
  if (ANTIGRAVITY_PERMISSION_RE.test(safe))
    return refuse(
      "effect-forbidden",
      `antigravity permission refusal: ${safe.slice(0, 320)}`,
    );
  if (AUTH_RE.test(safe))
    return refuse(
      "unauthorized",
      `the model's service refused the sign-in of antigravity while the agent ran: ${safe.slice(0, 320)}`,
    );
  if (QUOTA_RE.test(safe))
    return limitReached(
      "budget-exhausted",
      `the usage limit of antigravity was reached while the agent ran, and it names no reset time: ${safe.slice(0, 280)}`,
      undefined,
    );
  if (TIMEOUT_RE.test(safe))
    return refuse(
      "deadline-passed",
      `antigravity attempt timed out or was cancelled: ${safe.slice(0, 320)}`,
    );
  return undefined;
}

/** What agy 1.6 says when it could not reach Google to sign in; a sign-in that Google refused reads otherwise. */
const LOST_RE =
  /authentication failed or timed out|Eligibility check failed(?!.*(?:invalid_grant|Forbidden))/s;

/**
 * Whether a client that ended had only failed to sign in, so that it can be
 * started again: it does no work before its account was looked up.
 */
export const isSignInLost = (
  { code, stdout, stderr = "" }: AgentEnd,
  isSignedIn: boolean,
): boolean => !isSignedIn && code !== 0 && LOST_RE.test(`${stdout}\n${stderr}`);

function errorSuffix(envError: string): string {
  return envError ? `: ${redactOAuthText(envError).slice(0, 280)}` : "";
}

function classifyMissingEnvelope(end: AgentEnd, stderr: string): Refusal {
  const combined = [stderr.trim(), end.stdout.trim()]
    .filter((part) => part !== "")
    .join(" | ");
  if (end.code === 0)
    return (
      classifySignalText(stderr) ??
      refuse(
        "internal-defect",
        "antigravity produced malformed or incomplete JSON output",
      )
    );
  return (
    classifySignalText(combined) ??
    refuse(
      "internal-defect",
      `antigravity failed after launch (${end.signal ?? `exit code ${end.code}`})`,
    )
  );
}

function permissionRefusal(detail: string): Refusal {
  const safe = redactOAuthText(detail)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 320);
  return refuse("effect-forbidden", `antigravity permission refusal: ${safe}`);
}

function classifyEnvelopeStatus(
  end: AgentEnd,
  envelope: Record<string, unknown>,
  stderr: string,
): Refusal | undefined {
  const rawStatus = String(envelope.status);
  const safeStatus = redactOAuthText(rawStatus)
    .replace(/\s+/g, " ")
    .slice(0, 64);
  const envError = typeof envelope.error === "string" ? envelope.error : "";
  if (envError !== "" && ANTIGRAVITY_PERMISSION_RE.test(envError))
    return permissionRefusal(envError);
  if (rawStatus === "CANCELED" || rawStatus === "INTERRUPTED")
    return refuse(
      "deadline-passed",
      `antigravity ended with status ${safeStatus}${errorSuffix(envError || stderr)}`,
    );
  if (rawStatus === "SUCCESS" && end.code === 0) return undefined;
  const combined = [envError, stderr].filter((s) => s !== "").join(" | ");
  return (
    classifySignalText(combined) ??
    refuse(
      "internal-defect",
      `antigravity failed with status ${safeStatus}${errorSuffix(envError || stderr)}`,
    )
  );
}

/**
 * Inspect `agy -p`'s exit, stdout JSON envelope, latched stderr permission hit,
 * and stderr tail for any failure class. All error reasons are scrubbed of raw
 * OAuth values, and assistant prose inside JSON `response` fields never triggers
 * false-positive permission refusals.
 */
export function classifyAntigravityFailure(end: AgentEnd): Refusal | undefined {
  if (end.failure !== undefined)
    return refuse(
      "dependency-unavailable",
      `antigravity could not be started (${end.failure})`,
    );
  const stderr = end.stderr ?? "";
  if (ANTIGRAVITY_PERMISSION_RE.test(stderr)) return permissionRefusal(stderr);
  const nonJson = nonJsonStdoutLines(end.stdout);
  if (nonJson !== "" && ANTIGRAVITY_PERMISSION_RE.test(nonJson))
    return permissionRefusal(nonJson);
  const envelope = parseEnvelope(end.stdout);
  return envelope === undefined
    ? classifyMissingEnvelope(end, stderr)
    : classifyEnvelopeStatus(end, envelope, stderr);
}
