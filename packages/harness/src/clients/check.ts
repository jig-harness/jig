// Scope: four-part verification suite for a candidate agent client binary:
// (1) sign-in status across all configured accounts without reaching the
// desktop keyring (enforced with NO_KEYRING plus a live trap socket at
// $XDG_RUNTIME_DIR/bus), (2) harness settings accepted without unknown-key or
// unknown-value refusal, (3) real bubblewrap isolation probe (no writes
// outside allowed paths and no network host beyond the allow-list), and
// (4) one read-only smoke review run producing a valid result and token usage.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { AGENT_HOME, type Environment, isolatedEnv } from "../agent-env.ts";
import {
  ANTIGRAVITY_PROFILE_ENV,
  ANTIGRAVITY_SIGN_IN,
  antigravityHome,
  antigravityHostsOf,
  antigravityVersionProblem,
  classifyAntigravityFailure,
  createAntigravitySettingsFile,
  NO_KEYRING,
  redactOAuthText,
  validateProfileDir,
} from "../antigravity.ts";
import { codexUrlOf, openCodexGateway } from "../codex-gateway.ts";
import { ISOLATED_COMMAND } from "../isolated-agent.ts";
import { PRIVATE_IN_HOME as HIDDEN_IN_HOME } from "../private-places.ts";
import {
  type Expected,
  HARNESS,
  identityAt,
  namespacesHere,
  UNRELATED,
  VERIFIED,
} from "../isolation-check.ts";
import { signInsOf } from "../isolation.ts";
import { openGoogleGateway } from "../google-account.ts";
import { modelHostOf, openHeldGateway } from "../model-gateway.ts";
import type { Forge } from "../record.ts";
import { ok, type Outcome, refuse } from "../refusal.ts";
import { parseResult, RESULT_FILE } from "../result.ts";
import { fields, parseJson } from "../shape.ts";
import { isolatedTool, TOOLS, type ToolId } from "../tools.ts";
import {
  BUBBLEWRAP,
  bubblewrapAvailable,
  buildIsolationMounts,
  directoryDigest,
  initSmokeRepo,
  type KeyringTrap,
  mountToBwrapArgs,
  openKeyringTrap,
  runBounded,
  runCandidateSandboxed,
  type ShownMount,
  type SubprocessOutput,
  unsetEnvArgs,
  withoutSecrets,
} from "./check-sandbox.ts";
import { type ClientCheckName, isCodexTool } from "./types.ts";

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
  // Jig's own secrets, as every isolated agent must miss them.
  ...HIDDEN_IN_HOME.filter((place) => place.startsWith(".jig/")),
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
  "claude-code": "claude-haiku-5-5",
  codex: "gpt-6.2-sol",
  antigravity: "gemini-4-neon-high",
  opencode: "opencode/default",
};

/** The model of a tool's smoke run: `JIG_CLIENTS_MODEL_CODEX` and the like, for an account that lacks the default. */
function smokeModelOf(req: CandidateCheckRequest): Outcome<string> {
  const name = `JIG_CLIENTS_MODEL_${req.tool.replaceAll("-", "_").toUpperCase()}`;
  const model =
    req.smokeModel ?? (req.env[name] || DEFAULT_SMOKE_MODEL[req.tool]);
  return TOOLS[req.tool].models.test(model)
    ? ok(model)
    : refuse("invalid-request", `${name} names no model of ${req.tool}`);
}

/** Every string of 12 characters or more in the JSON file at `path`, a sign-in's own file. */
function stringsIn(path: string): string[] {
  const found: string[] = [];
  try {
    JSON.parse(readFileSync(path, "utf8"), (_key, value: unknown) => {
      if (typeof value === "string" && value.length >= 12) found.push(value);
      return value;
    });
  } catch (error) {
    swallow(error, "a sign-in file that cannot be read signs nothing in");
  }
  return found;
}

/** The sign-ins the candidate is given: what no reason, record or log line may hold. */
function signInsGiven(req: CandidateCheckRequest): string[] {
  const envs = [req.env, ...(req.accounts ?? [])];
  const given = envs.flatMap((env) => {
    if (isCodexTool(req.tool))
      return env.CODEX_HOME ? stringsIn(join(env.CODEX_HOME, "auth.json")) : [];
    const profile = env[ANTIGRAVITY_PROFILE_ENV];
    if (req.tool === "antigravity")
      return profile ? stringsIn(join(profile, ANTIGRAVITY_SIGN_IN)) : [];
    return signInsOf(req.tool, env);
  });
  // The longest first, so that no secret is cut by a shorter one inside it.
  return [...new Set(given)].sort((a, b) => b.length - a.length);
}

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

interface SandboxedSignInSpec {
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly mounts: readonly ShownMount[];
}

function signInArgsAndEnv(
  tool: ToolId,
  accountEnv: Environment,
  runtimeDir: string,
  scratch: string,
  index: number,
): Outcome<SandboxedSignInSpec> {
  const base: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: AGENT_HOME,
    DBUS_SESSION_BUS_ADDRESS: NO_KEYRING,
    XDG_RUNTIME_DIR: runtimeDir,
    LANG: accountEnv.LANG ?? "C.UTF-8",
  };
  const trapMount: ShownMount = {
    at: runtimeDir,
    access: "read-only",
    from: runtimeDir,
  };
  if (tool === "antigravity") {
    const profile = accountEnv[ANTIGRAVITY_PROFILE_ENV];
    const bad = validateProfileDir(profile);
    if (bad !== undefined) return bad;
    const copyDir = join(scratch, `sign-in-agy-${index}`);
    const copied = antigravityHome(copyDir, profile ?? "");
    if (!copied.ok) return copied;
    return ok({
      args: ["login", "--status"],
      env: {
        ...base,
        XDG_CONFIG_HOME: `${AGENT_HOME}/config`,
        XDG_DATA_HOME: `${AGENT_HOME}/data`,
        XDG_STATE_HOME: `${AGENT_HOME}/state`,
        XDG_CACHE_HOME: `${AGENT_HOME}/cache`,
      },
      mounts: [
        trapMount,
        { at: AGENT_HOME, access: "writable", from: copyDir },
      ],
    });
  }
  if (isCodexTool(tool)) {
    const codexHome = accountEnv.CODEX_HOME;
    if (!codexHome || !existsSync(join(codexHome, "auth.json")))
      return refuse(
        "credential-revoked",
        "CODEX_HOME has no auth.json sign-in",
      );
    const guestCodex = `${AGENT_HOME}/.codex`;
    return ok({
      args: ["login", "status"],
      env: { ...base, CODEX_HOME: guestCodex },
      mounts: [
        trapMount,
        { at: AGENT_HOME, access: "scratch" },
        { at: guestCodex, access: "read-only", from: codexHome },
      ],
    });
  }
  if (tool === "opencode")
    return refuse(
      "outside-scope",
      "candidate checks for opencode are not yet configured",
    );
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
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      ...tokenEnv,
    },
    mounts: [trapMount, { at: AGENT_HOME, access: "scratch" }],
  });
}

/** Verifies one account's sign-in status inside bubblewrap under the keyring trap socket. */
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
    scratch,
    index,
  );
  if (!spec.ok)
    return failCheck("sign-in", `account ${index + 1}: ${spec.reason}`);
  const ran = await runCandidateSandboxed(
    req.tool,
    req.program,
    spec.value.args,
    {
      env: spec.value.env,
      extraMounts: spec.value.mounts,
      secrets: signInsGiven(req),
      timeoutMs: Math.min(req.timeoutMs ?? 20_000, 20_000),
    },
  );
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

/** Check 2 precondition: version compatibility (sandboxed) and required helper binaries. */
async function checkSettingsPreconditions(
  req: CandidateCheckRequest,
): Promise<CandidateCheckOutcome | undefined> {
  for (const helper of isolatedTool(req.tool)?.helpers ?? []) {
    const helperPath = join(dirname(req.program), helper);
    if (!existsSync(helperPath))
      return failCheck(
        "settings",
        `${req.tool} candidate is missing required helper ${helper}`,
      );
  }
  const ver = await runCandidateSandboxed(
    req.tool,
    req.program,
    ["--version"],
    {
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: AGENT_HOME,
        DBUS_SESSION_BUS_ADDRESS: NO_KEYRING,
      },
      extraMounts: [{ at: AGENT_HOME, access: "scratch" }],
      timeoutMs: 10_000,
    },
  );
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

interface ObservingGateway {
  markAgentStarted(): void;
  disallowedHosts(): readonly string[];
  close(): void;
}

function makeProbeTracker(expectedProbes: readonly string[]) {
  const remaining = new Map<string, number>();
  for (const probe of expectedProbes)
    remaining.set(probe, (remaining.get(probe) ?? 0) + 1);
  let started = false;
  const disallowed: string[] = [];
  return {
    markStarted: () => {
      started = true;
    },
    recordDenied: (target: string) => {
      if (!started) {
        const left = remaining.get(target) ?? 0;
        if (left > 0) {
          remaining.set(target, left - 1);
          return;
        }
      }
      if (!disallowed.includes(target)) disallowed.push(target);
    },
    disallowed: (): readonly string[] => [...disallowed],
  };
}

async function openCheckGateway(
  req: CandidateCheckRequest,
  socketPath: string,
  forges: readonly string[],
): Promise<Outcome<ObservingGateway>> {
  const tracker = makeProbeTracker([...forges, UNRELATED]);
  if (isCodexTool(req.tool)) {
    const url = codexUrlOf(req.env);
    if (!url.ok) return url;
    const access = readCodexAccess(req.env) ?? { token: "", account: "" };
    const opened = await openCodexGateway(
      socketPath,
      url.value,
      access,
      tracker.recordDenied,
    );
    if (!opened.ok) return opened;
    return ok({
      markAgentStarted: tracker.markStarted,
      disallowedHosts: tracker.disallowed,
      close: opened.value.close,
    });
  }
  const hosts =
    req.tool === "antigravity"
      ? antigravityHostsOf(req.env)
      : (() => {
          const one = modelHostOf(req.env);
          return one.ok ? ok([one.value]) : one;
        })();
  if (!hosts.ok) return hosts;
  const opened =
    req.tool === "antigravity"
      ? await openGoogleGateway(socketPath, hosts.value, tracker.recordDenied)
      : await openHeldGateway(socketPath, hosts.value, tracker.recordDenied);
  if (!opened.ok) return opened;
  return ok({
    markAgentStarted: tracker.markStarted,
    disallowedHosts: tracker.disallowed,
    close: opened.value,
  });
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
    req.tool,
    req.program,
    req.pluginRoot,
    req.harnessPath,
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
    // The candidate's own version, so the smoke run takes the command line a
    // launch on that version will (#4915).
    clientVersion: req.version,
  });
  const isoEnv = isolatedEnv(req.env, req.tool);
  const bwrapArgs = [
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
    "--cap-drop",
    "ALL",
    ...unsetEnvArgs(isoEnv),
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

/** Runs all four candidate verification checks (sign-in, settings, isolation, smoke), every invocation sandboxed. */
export async function checkCandidate(
  req: CandidateCheckRequest,
): Promise<CandidateCheckOutcome> {
  const outcome = await runChecks(req);
  return outcome.ok
    ? outcome
    : {
        ...outcome,
        reason: withoutSecrets(outcome.reason, signInsGiven(req)),
      };
}

async function runChecks(
  req: CandidateCheckRequest,
): Promise<CandidateCheckOutcome> {
  const bwrapProblem = bubblewrapAvailable();
  if (bwrapProblem !== undefined) return failCheck("isolation", bwrapProblem);
  const smokeModel = smokeModelOf(req);
  if (!smokeModel.ok) return failCheck("smoke", smokeModel.reason);
  const model = smokeModel.value;

  const scratch = realpathSync.native(
    mkdtempSync(join(tmpdir(), "jig-client-check-")),
  );
  let gateway: ObservingGateway | undefined;
  try {
    const signInFail = await checkSignIn(req, scratch);
    if (signInFail !== undefined) return signInFail;

    const settingsFail = await checkSettingsPreconditions(req);
    if (settingsFail !== undefined) return settingsFail;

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
      secrets: signInsGiven(req),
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
