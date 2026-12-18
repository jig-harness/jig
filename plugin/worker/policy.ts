/**
 * Trust boundary and account admission for `jig worker`:
 * - Resolves the target repository root and canonical repo identifier without
 *   consulting the working tree's `.config/jig.yaml`, `JIG_OVERLAY`, or user
 *   configuration layers.
 * - Reads `dispatch.allowed_providers` strictly from the repository's default
 *   branch git ref (`refs/remotes/origin/HEAD`, or a single unambiguous
 *   `refs/remotes/<remote>/HEAD`), failing closed (`policy-unreadable`) when
 *   missing, symlinked, or malformed.
 * - Evaluates candidate accounts against `providerRefusal`, `providerHold`,
 *   active walls (`accountWall`, `outsideQuotaWall`, `evaluateReserve`),
 *   pay-per-token `spend_cap`, and available slot capacity without ever
 *   resolving credentials or spawning a worker.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { effectiveAccountWall } from "../dispatch/lib/accounts.ts";
import type {
  MachineAccount,
  MachineConfig,
} from "../dispatch/lib/machine-config.ts";
import { providerHold } from "../shared/machine-file/provider-account.ts";
import {
  type AllowList,
  allowedProviders,
  providerRefusal,
} from "../shared/machine-file/provider-allow.ts";
import { capRefusal, spendOf } from "../dispatch/lib/provider-spend.ts";
import { resolvedModelFor } from "../shared/machine-file/worker-profiles.ts";
import type {
  WorkerRoleConfig,
  WorkersSettings,
} from "../shared/machine-file/workers-config.ts";
import { stateRoot as dispatchStateRoot } from "../dispatch/receipts.ts";
import { claudeCode } from "../shared/agent-harness/claude-code.ts";
import { codex } from "../shared/agent-harness/codex.ts";
import { harnessNamed } from "../shared/agent-harness/index.ts";
import { opencode } from "../shared/agent-harness/opencode.ts";
import {
  isMapping,
  OVERLAY_RELPATH,
  parseConfigText,
} from "../shared/config-layers.ts";
import { swallow } from "../shared/errors.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import { git, gitIdentityEnv } from "../shared/proc.ts";
import { GIT_READ_FLAGS, oneLine } from "../shared/repo-command.ts";
import { currentMs } from "../shared/time.ts";
import { readActiveLeases, readDispatchSlots } from "./leases.ts";
import {
  defaultModeForRole,
  type RefusalCode,
  type WorkerCheckCandidate,
  type WorkerCheckResult,
  workerStateRoot,
} from "./types.ts";

const SUPPORTED_WORKER_VENDORS = new Set<string>([
  claudeCode.name,
  codex.name,
  opencode.name,
]);
const GIT_TIMEOUT_SEC = 15;

export interface RepoContext {
  dir: string;
  repoRoot: string;
  repo: string;
}

export interface AdmittedRolePlan {
  repoContext: RepoContext;
  role: string;
  roleConfig: WorkerRoleConfig;
  admittedAccounts: MachineAccount[];
  primaryAccount: MachineAccount;
  availableSlots: number;
  hostMaxConcurrency: number;
  roleMaxConcurrency: number;
  timeoutMs: number;
  maxTurns: number | null;
  dispatchHeldByAccount: Map<string, number>;
  check: WorkerCheckResult;
}

export type RoleAdmissionResult =
  | { ok: true; plan: AdmittedRolePlan }
  | {
      ok: false;
      code: RefusalCode;
      reason: string;
      check: WorkerCheckResult;
    };

function gitReadOptions(cwd: string) {
  return {
    cwd,
    env: gitIdentityEnv(),
    stderr: "pipe" as const,
    timeoutSec: GIT_TIMEOUT_SEC,
  };
}

/** Extract lowercased `owner/name` from a standard Git remote URL, or `null`. */
function parseRemoteSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (trimmed === "") return null;
  const scp = /^[^@\s]+@[^:\s]+:(.+?)(?:\.git)?\/?$/.exec(trimmed);
  let pathPart: string | null = scp?.[1] ?? null;
  if (pathPart === null) {
    try {
      const url = new URL(trimmed);
      if (url.protocol === "file:" || url.hostname === "") return null;
      pathPart = url.pathname.replace(/^\/+/, "").replace(/\.git\/?$/, "");
    } catch (error) {
      swallow(
        error,
        "remote URL is not a standard URL; falling back to repo path",
      );
      return null;
    }
  }
  const segments = pathPart.split("/").filter((part) => part !== "");
  if (segments.length < 2) return null;
  const owner = segments[segments.length - 2];
  const name = segments[segments.length - 1];
  if (
    owner === undefined ||
    name === undefined ||
    !/^[A-Za-z0-9._-]+$/.test(owner) ||
    !/^[A-Za-z0-9._-]+$/.test(name)
  )
    return null;
  return `${owner}/${name}`.toLowerCase();
}

/** Resolve target directory's git root and canonical `repo` identifier. */
export async function resolveRepoContext(
  dirInput: string,
): Promise<Outcome<RepoContext, "invalid-dir" | "policy-unreadable">> {
  const dir = resolve(dirInput);
  if (!existsSync(dir))
    return failed("invalid-dir", `--dir does not exist: ${dir}`);
  try {
    if (!statSync(dir).isDirectory())
      return failed("invalid-dir", `--dir is not a directory: ${dir}`);
  } catch (error) {
    return failed(
      "invalid-dir",
      `--dir cannot be read: ${oneLine(error instanceof Error ? error.message : String(error))}`,
    );
  }
  const top = await git(
    [...GIT_READ_FLAGS, "rev-parse", "--show-toplevel"],
    gitReadOptions(dir),
  );
  const rootRaw = top.stdout.trim();
  if (top.code !== 0 || rootRaw === "") {
    const detail = oneLine(top.stderrTail || top.stderr);
    return failed(
      "policy-unreadable",
      `${dir} is not inside a readable git repository; default-branch provider policy cannot be resolved${detail !== "" ? ` (${detail})` : ""}`,
    );
  }
  let repoRoot = rootRaw;
  try {
    repoRoot = realpathSync(rootRaw);
  } catch (error) {
    swallow(error, "repoRoot realpath fallback");
  }
  const remote = await git(
    [...GIT_READ_FLAGS, "remote", "get-url", "origin"],
    gitReadOptions(repoRoot),
  );
  const slug = remote.code === 0 ? parseRemoteSlug(remote.stdout) : null;
  return ok({ dir, repoRoot, repo: slug ?? repoRoot });
}

async function checkOriginHeadRef(
  repoRoot: string,
): Promise<Outcome<string | null, "policy-unreadable">> {
  const originHead = await git(
    [...GIT_READ_FLAGS, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    gitReadOptions(repoRoot),
  );
  if (originHead.code === 0) {
    const full = originHead.stdout.trim();
    if (!full.startsWith("refs/remotes/origin/")) {
      return failed(
        "policy-unreadable",
        `refs/remotes/origin/HEAD points outside refs/remotes/origin/: ${full}`,
      );
    }
    return ok(full);
  }
  if (originHead.code !== 1)
    return failed(
      "policy-unreadable",
      `could not read refs/remotes/origin/HEAD: ${oneLine(originHead.stderrTail || originHead.stderr)}`,
    );
  // If origin/HEAD exists as a non-symbolic ref, fail closed rather than guessing.
  const direct = await git(
    [
      ...GIT_READ_FLAGS,
      "rev-parse",
      "--verify",
      "--quiet",
      "refs/remotes/origin/HEAD",
    ],
    gitReadOptions(repoRoot),
  );
  if (direct.code === 0) {
    return failed(
      "policy-unreadable",
      "refs/remotes/origin/HEAD is not a valid remote symbolic ref",
    );
  }
  return ok(null);
}

async function findSoleRemoteHeadRef(
  repoRoot: string,
): Promise<Outcome<string | null, "policy-unreadable">> {
  const remotes = await git(
    [...GIT_READ_FLAGS, "remote"],
    gitReadOptions(repoRoot),
  );
  if (remotes.code !== 0) {
    const detail = oneLine(remotes.stderrTail || remotes.stderr);
    return failed(
      "policy-unreadable",
      `could not list git remotes${detail !== "" ? `: ${detail}` : ""}`,
    );
  }
  const names = remotes.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  // Never let a secondary remote override an existing `origin` remote.
  if (names.includes("origin") || names.length !== 1) return ok(null);
  const soleRemote = names[0] as string;
  const headRef = `refs/remotes/${soleRemote}/HEAD`;
  const sym = await git(
    [...GIT_READ_FLAGS, "symbolic-ref", "--quiet", headRef],
    gitReadOptions(repoRoot),
  );
  if (sym.code === 1) return ok(null);
  if (sym.code !== 0)
    return failed(
      "policy-unreadable",
      `could not read ${headRef}: ${oneLine(sym.stderrTail || sym.stderr)}`,
    );
  const target = sym.stdout.trim();
  const expectedPrefix = `refs/remotes/${soleRemote}/`;
  if (!target.startsWith(expectedPrefix)) {
    return failed(
      "policy-unreadable",
      `${headRef} points outside ${expectedPrefix}: ${target}`,
    );
  }
  return ok(target);
}

async function findFallbackBranchRef(
  repoRoot: string,
): Promise<Outcome<string | null, "policy-unreadable">> {
  const found: Array<{ ref: string; commit: string }> = [];
  for (const fallback of [
    "refs/remotes/origin/main",
    "refs/remotes/origin/master",
  ]) {
    const verified = await git(
      [
        ...GIT_READ_FLAGS,
        "rev-parse",
        "--verify",
        "--quiet",
        `${fallback}^{commit}`,
      ],
      gitReadOptions(repoRoot),
    );
    const commit = verified.stdout.trim();
    if (verified.code === 0 && commit !== "")
      found.push({ ref: fallback, commit });
  }
  if (found.length === 0) return ok(null);
  if (found.length > 1 && found[0]?.commit !== found[1]?.commit) {
    return failed(
      "policy-unreadable",
      "both origin/main and origin/master exist at different commits with origin/HEAD unset; run `git remote set-head origin --auto`",
    );
  }
  return ok(found[0]?.ref ?? null);
}

/**
 * Resolve the repository's default branch ref strictly from remote-tracking
 * refs inside `.git` (`refs/remotes/origin/HEAD`, a sole non-`origin` remote's
 * `HEAD`, else an unambiguous `refs/remotes/origin/main` or `origin/master`).
 * Never reads working-tree `.config/jig.yaml`, checked-out branches,
 * `JIG_OVERLAY`, or user config layers.
 */
async function resolveDefaultBranchCommit(
  repoRoot: string,
): Promise<Outcome<{ ref: string; commit: string }, "policy-unreadable">> {
  const originHead = await checkOriginHeadRef(repoRoot);
  if (!originHead.ok) return originHead;
  let targetRef = originHead.value;
  if (targetRef === null) {
    const soleHead = await findSoleRemoteHeadRef(repoRoot);
    if (!soleHead.ok) return soleHead;
    targetRef = soleHead.value;
  }
  if (targetRef === null) {
    const fallback = await findFallbackBranchRef(repoRoot);
    if (!fallback.ok) return fallback;
    targetRef = fallback.value;
  }
  if (targetRef === null)
    return failed(
      "policy-unreadable",
      "default branch cannot be resolved (no origin/HEAD, origin/main or origin/master; run `git remote set-head origin --auto`)",
    );
  const rev = await git(
    [
      ...GIT_READ_FLAGS,
      "rev-parse",
      "--verify",
      "--quiet",
      `${targetRef}^{commit}`,
    ],
    gitReadOptions(repoRoot),
  );
  const commit = rev.stdout.trim();
  if (rev.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) {
    const detail = oneLine(rev.stderrTail || rev.stderr);
    return failed(
      "policy-unreadable",
      `default branch ref ${targetRef} does not resolve to a commit${detail !== "" ? `: ${detail}` : ""}`,
    );
  }
  return ok({ ref: targetRef.slice("refs/remotes/".length), commit });
}

function parseAllowListYaml(
  source: string,
  repo: string,
  ref: string,
): Outcome<AllowList, "policy-unreadable"> {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseConfigText(source, `${OVERLAY_RELPATH} on ${ref}`);
  } catch (error) {
    return failed(
      "policy-unreadable",
      oneLine(error instanceof Error ? error.message : String(error)),
      error,
    );
  }
  const dispatch = parsed.dispatch;
  if (dispatch === undefined || dispatch === null)
    return ok({ repo, providers: null });
  if (!isMapping(dispatch))
    return failed(
      "policy-unreadable",
      `dispatch in ${OVERLAY_RELPATH} on ${ref} must be a mapping`,
    );
  const checked = allowedProviders(dispatch.allowed_providers);
  if (!checked.ok)
    return failed(
      "policy-unreadable",
      `${OVERLAY_RELPATH} on ${ref}: ${checked.failure.reason}`,
    );
  return ok({ repo, providers: checked.value });
}

/**
 * Read `dispatch.allowed_providers` strictly from `<default-branch>:.config/jig.yaml`.
 * Fails closed (`policy-unreadable`) if the default branch is unresolvable,
 * `.config/jig.yaml` is a symlink/non-blob, invalid YAML, or carries an invalid
 * `dispatch.allowed_providers` value.
 */
export async function readDefaultBranchAllowList(
  repoRoot: string,
  repo: string,
): Promise<Outcome<AllowList, "policy-unreadable">> {
  const branch = await resolveDefaultBranchCommit(repoRoot);
  if (!branch.ok) return branch;
  const { ref, commit } = branch.value;

  const tree = await git(
    [...GIT_READ_FLAGS, "ls-tree", commit, "--", OVERLAY_RELPATH],
    gitReadOptions(repoRoot),
  );
  if (tree.code !== 0)
    return failed(
      "policy-unreadable",
      `could not inspect ${OVERLAY_RELPATH} on ${ref}: ${oneLine(tree.stderrTail || tree.stderr)}`,
    );
  const entry = tree.stdout.trim();
  // No `.config/jig.yaml` on the default branch means no explicit allow list (default rule applies).
  if (entry === "") return ok({ repo, providers: null });
  const mode = entry.split(/\s+/)[0] ?? "";
  if (mode !== "100644" && mode !== "100755")
    return failed(
      "policy-unreadable",
      `${OVERLAY_RELPATH} on ${ref} is not a regular file (git mode ${mode})`,
    );

  const show = await git(
    [...GIT_READ_FLAGS, "show", `${commit}:${OVERLAY_RELPATH}`],
    gitReadOptions(repoRoot),
  );
  if (show.code !== 0)
    return failed(
      "policy-unreadable",
      `${OVERLAY_RELPATH} on ${ref} could not be read: ${oneLine(show.stderrTail || show.stderr)}`,
    );
  return parseAllowListYaml(show.stdout, repo, ref);
}

/** Provider name reported in telemetry & check output for `account`. */
export function accountProviderName(account: MachineAccount): string {
  if (account.provider !== undefined) return account.provider.provider;
  if (account.vendor === claudeCode.name) return "anthropic";
  if (account.vendor === codex.name) return "openai";
  return account.vendor;
}

/** Harness identifier reported in telemetry & check output for `account`. */
export function accountHarnessName(account: MachineAccount): string {
  if (account.provider !== undefined) return account.provider.harness;
  return harnessNamed(account.vendor)?.runtime ?? account.vendor;
}

const REFUSAL_PROGRESS_ORDER: Readonly<Record<RefusalCode, number>> = {
  "role-not-configured": 0,
  "policy-unreadable": 1,
  "provider-not-allowed": 2,
  "provider-held": 3,
  "wall-active": 4,
  "spend-cap-exceeded": 5,
  "capacity-exhausted": 6,
};

function bestCandidateRefusal(candidates: readonly WorkerCheckCandidate[]): {
  code: RefusalCode;
  reason: string;
} {
  let chosen: { code: RefusalCode; reason: string } = {
    code: "role-not-configured",
    reason: "no candidate accounts configured for role",
  };
  let bestRank = -1;
  for (const candidate of candidates) {
    if (candidate.reason_code === null) continue;
    const rank = REFUSAL_PROGRESS_ORDER[candidate.reason_code] ?? 0;
    if (rank > bestRank) {
      bestRank = rank;
      chosen = {
        code: candidate.reason_code,
        reason: candidate.reason ?? candidate.reason_code,
      };
    }
  }
  return chosen;
}

function emptyCheck(
  role: string,
  repo: string | null,
  code: RefusalCode,
  reason: string,
  candidates: WorkerCheckCandidate[] = [],
): WorkerCheckResult {
  return {
    available: false,
    role,
    default_mode: defaultModeForRole(role),
    account: null,
    provider: null,
    harness: null,
    model: null,
    effort: null,
    timeout_ms: null,
    max_concurrency: null,
    max_turns: null,
    available_slots: 0,
    repo,
    reason_code: code,
    reason,
    candidates,
  };
}

export interface AdmissionOptions {
  role: string;
  machine: MachineConfig | null;
  repoContext: RepoContext;
  stateDir?: string;
  dispatchRoot?: string;
  nowMs?: number;
  /** True for `jig worker check`: never creates directories, locks, or prunes wall/lease files. */
  readOnly?: boolean;
}

interface CandidateEvalContext {
  role: string;
  allow: AllowList;
  nowMs: number;
  dispatchRoot: string;
  wallBackoffMs: number;
  hostMaxConcurrency: number;
  roleMaxConcurrency: number;
  hostFree: number;
  roleFree: number;
  leasesTotal: number;
  leasesByAccount: ReadonlyMap<string, number>;
  leasesUnreadable: string | undefined;
  dispatchHeldByAccount: ReadonlyMap<string, number>;
  unrecordedWallAccounts: ReadonlySet<string>;
  dispatchUnreadable: boolean;
  dispatchUnreadableReason: string | undefined;
}

function refusedCandidate(
  account: string,
  provider: string,
  harness: string,
  code: RefusalCode,
  reason: string,
): WorkerCheckCandidate {
  return {
    account,
    provider,
    harness,
    admitted: false,
    free_slots: 0,
    reason_code: code,
    reason,
  };
}

function checkAccountPolicy(
  account: MachineAccount,
  allow: AllowList,
): { code: RefusalCode; reason: string } | null {
  const allowRefusal = providerRefusal(account, allow);
  if (allowRefusal !== null)
    return { code: "provider-not-allowed", reason: allowRefusal };
  if (!SUPPORTED_WORKER_VENDORS.has(account.vendor))
    return {
      code: "provider-held",
      reason: `account '${account.name}' uses unsupported worker harness '${account.vendor}'`,
    };
  if (account.vendor === opencode.name && account.provider === undefined)
    return {
      code: "provider-held",
      reason: `account '${account.name}' uses opencode without kind: provider`,
    };
  const held = providerHold(account);
  return held === null ? null : { code: "provider-held", reason: held };
}

function checkAccountQuota(
  account: MachineAccount,
  ctx: CandidateEvalContext,
): { code: RefusalCode; reason: string } | null {
  if (ctx.unrecordedWallAccounts.has(account.name))
    return {
      code: "wall-active",
      reason: `${account.name} has a launch that ended on an unrecorded wall`,
    };
  // Always pass prune=false so worker admission never opens state.sqlite
  // read-write, migrates dispatcher schema, or prunes dispatcher wall files.
  const wall = effectiveAccountWall(
    account,
    ctx.nowMs,
    ctx.dispatchRoot,
    ctx.wallBackoffMs,
    false,
  );
  if (wall !== null)
    return {
      code: "wall-active",
      reason: `${account.name} is walled until ${wall.resetAt} (${wall.source})`,
    };
  const spendRefusal = capRefusal(spendOf(account, ctx.nowMs));
  return spendRefusal === null
    ? null
    : { code: "spend-cap-exceeded", reason: spendRefusal };
}

function evaluateCandidateAccount(
  name: string,
  account: MachineAccount | undefined,
  ctx: CandidateEvalContext,
): {
  candidate: WorkerCheckCandidate;
  admitted?: { account: MachineAccount; accountFree: number };
} {
  if (account === undefined) {
    return {
      candidate: refusedCandidate(
        name,
        "unknown",
        "unknown",
        "role-not-configured",
        `account '${name}' is not listed in accounts`,
      ),
    };
  }
  const provider = accountProviderName(account);
  const harness = accountHarnessName(account);
  const policyDenial = checkAccountPolicy(account, ctx.allow);
  if (policyDenial !== null) {
    return {
      candidate: refusedCandidate(
        name,
        provider,
        harness,
        policyDenial.code,
        policyDenial.reason,
      ),
    };
  }
  if (ctx.leasesUnreadable !== undefined) {
    return {
      candidate: refusedCandidate(
        name,
        provider,
        harness,
        "capacity-exhausted",
        ctx.leasesUnreadable,
      ),
    };
  }
  if (ctx.dispatchUnreadable) {
    return {
      candidate: refusedCandidate(
        name,
        provider,
        harness,
        "capacity-exhausted",
        ctx.dispatchUnreadableReason ??
          "dispatcher state.sqlite exists but could not be read for slot accounting",
      ),
    };
  }
  const quotaDenial = checkAccountQuota(account, ctx);
  if (quotaDenial !== null) {
    return {
      candidate: refusedCandidate(
        name,
        provider,
        harness,
        quotaDenial.code,
        quotaDenial.reason,
      ),
    };
  }
  const dispatchHeld = ctx.dispatchHeldByAccount.get(name) ?? 0;
  const workerHeld = ctx.leasesByAccount.get(name) ?? 0;
  const accountFree = Math.max(
    0,
    account.maxPerAccount - (dispatchHeld + workerHeld),
  );
  const effectiveFree = Math.min(accountFree, ctx.hostFree, ctx.roleFree);
  if (effectiveFree <= 0) {
    const reason =
      ctx.hostFree <= 0
        ? `workers.max_concurrency (${ctx.hostMaxConcurrency}) reached (${ctx.leasesTotal} active)`
        : ctx.roleFree <= 0
          ? `role '${ctx.role}' max_concurrency (${ctx.roleMaxConcurrency}) reached`
          : `account '${name}' max_per_account (${account.maxPerAccount}) reached (${dispatchHeld} dispatch + ${workerHeld} worker active)`;
    return {
      candidate: refusedCandidate(
        name,
        provider,
        harness,
        "capacity-exhausted",
        reason,
      ),
    };
  }
  return {
    candidate: {
      account: name,
      provider,
      harness,
      admitted: true,
      free_slots: effectiveFree,
      reason_code: null,
      reason: null,
    },
    admitted: { account, accountFree },
  };
}

function roleMaxTurns(
  roleConfig: WorkerRoleConfig,
  workers: WorkersSettings,
): number | null {
  return roleConfig.maxTurns ?? workers.defaultMaxTurns ?? null;
}

function buildAdmittedPlan(params: {
  role: string;
  roleConfig: WorkerRoleConfig;
  repoContext: RepoContext;
  admittedAccounts: MachineAccount[];
  primaryAccount: MachineAccount;
  candidates: WorkerCheckCandidate[];
  hostMaxConcurrency: number;
  roleMaxConcurrency: number;
  hostFree: number;
  roleFree: number;
  totalCandidateSlots: number;
  timeoutMs: number;
  maxTurns: number | null;
  dispatchHeldByAccount: Map<string, number>;
}): RoleAdmissionResult {
  const availableSlots = Math.min(
    params.hostFree,
    params.roleFree,
    params.totalCandidateSlots,
  );
  const check: WorkerCheckResult = {
    available: true,
    role: params.role,
    default_mode: defaultModeForRole(params.role),
    account: params.primaryAccount.name,
    provider: accountProviderName(params.primaryAccount),
    harness: accountHarnessName(params.primaryAccount),
    model: resolvedModelFor(params.roleConfig, params.primaryAccount),
    effort: params.roleConfig.effort ?? null,
    timeout_ms: params.timeoutMs,
    max_concurrency: Math.min(
      params.hostMaxConcurrency,
      params.roleMaxConcurrency,
    ),
    max_turns: params.maxTurns,
    available_slots: availableSlots,
    repo: params.repoContext.repo,
    reason_code: null,
    reason: null,
    candidates: params.candidates,
  };
  return {
    ok: true,
    plan: {
      repoContext: params.repoContext,
      role: params.role,
      roleConfig: params.roleConfig,
      admittedAccounts: params.admittedAccounts,
      primaryAccount: params.primaryAccount,
      availableSlots,
      hostMaxConcurrency: params.hostMaxConcurrency,
      roleMaxConcurrency: params.roleMaxConcurrency,
      timeoutMs: params.timeoutMs,
      maxTurns: params.maxTurns,
      dispatchHeldByAccount: params.dispatchHeldByAccount,
      check,
    },
  };
}

function admissionRefusal(
  role: string,
  repo: string,
  code: RefusalCode,
  reason: string,
  candidates: WorkerCheckCandidate[] = [],
): RoleAdmissionResult {
  return {
    ok: false,
    code,
    reason,
    check: emptyCheck(role, repo, code, reason, candidates),
  };
}

/**
 * Evaluate role configuration, default-branch `dispatch.allowed_providers`,
 * account holds, active walls/reserves, pay-per-token spend caps, and live
 * slot capacity. Never resolves credentials or spawns a worker.
 */
export async function evaluateRoleAdmission(
  options: AdmissionOptions,
): Promise<RoleAdmissionResult> {
  const { role, machine, repoContext } = options;
  const stateDir = options.stateDir ?? workerStateRoot();
  const dispatchRoot = options.dispatchRoot ?? dispatchStateRoot();
  const nowMs = options.nowMs ?? currentMs();

  const workers = machine?.workers;
  const roleConfig = workers?.roles[role];
  if (machine === null || workers === undefined || roleConfig === undefined) {
    const reason =
      machine === null
        ? `worker role '${role}' is not configured (no dispatch.yaml found)`
        : `worker role '${role}' is not configured under workers.roles in ${machine.path}`;
    return admissionRefusal(
      role,
      repoContext.repo,
      "role-not-configured",
      reason,
    );
  }

  const allow = await readDefaultBranchAllowList(
    repoContext.repoRoot,
    repoContext.repo,
  );
  if (!allow.ok) {
    return admissionRefusal(
      role,
      repoContext.repo,
      "policy-unreadable",
      allow.failure.reason,
    );
  }

  const dispatchSlots = await readDispatchSlots(machine.accounts, dispatchRoot);
  const readOnly = options.readOnly === true;
  const leases = readActiveLeases(stateDir, !readOnly);
  const hostMaxConcurrency = workers.maxConcurrency;
  const roleMaxConcurrency = roleConfig.maxConcurrency ?? hostMaxConcurrency;
  const hostFree = Math.max(0, hostMaxConcurrency - leases.total);
  const roleFree = Math.max(
    0,
    roleMaxConcurrency - (leases.byRole.get(role) ?? 0),
  );
  const evalCtx: CandidateEvalContext = {
    role,
    allow: allow.value,
    nowMs,
    dispatchRoot,
    wallBackoffMs: machine.wallBackoffMs,
    hostMaxConcurrency,
    roleMaxConcurrency,
    hostFree,
    roleFree,
    leasesTotal: leases.total,
    leasesByAccount: leases.byAccount,
    leasesUnreadable: leases.unreadable,
    dispatchHeldByAccount: dispatchSlots.heldByAccount,
    unrecordedWallAccounts: dispatchSlots.unrecordedWallAccounts,
    dispatchUnreadable: dispatchSlots.unreadable,
    dispatchUnreadableReason: dispatchSlots.unreadableReason,
  };

  const byName = new Map(machine.accounts.map((a) => [a.name, a]));
  const candidates: WorkerCheckCandidate[] = [];
  const admittedAccounts: MachineAccount[] = [];
  let totalCandidateSlots = 0;
  for (const name of roleConfig.accounts) {
    const evaluated = evaluateCandidateAccount(name, byName.get(name), evalCtx);
    candidates.push(evaluated.candidate);
    if (evaluated.admitted === undefined) continue;
    admittedAccounts.push(evaluated.admitted.account);
    totalCandidateSlots += evaluated.admitted.accountFree;
  }

  const primaryAccount = admittedAccounts[0];
  if (primaryAccount === undefined) {
    const refusal = bestCandidateRefusal(candidates);
    return admissionRefusal(
      role,
      repoContext.repo,
      refusal.code,
      refusal.reason,
      candidates,
    );
  }

  return buildAdmittedPlan({
    role,
    roleConfig,
    repoContext,
    admittedAccounts,
    primaryAccount,
    candidates,
    hostMaxConcurrency,
    roleMaxConcurrency,
    hostFree,
    roleFree,
    totalCandidateSlots,
    timeoutMs: roleConfig.timeoutMs ?? workers.defaultTimeoutMs,
    maxTurns: roleMaxTurns(roleConfig, workers),
    dispatchHeldByAccount: dispatchSlots.heldByAccount,
  });
}
