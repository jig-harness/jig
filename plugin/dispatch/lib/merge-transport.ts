/** Recheck admission before the App writes at the certified head. */
import { isRecord } from "../../shared/guards.ts";
import { ok } from "../../shared/outcome.ts";
import {
  type OutboundFailure,
  outboundOf,
} from "../../shared/outbound/failure.ts";
import { githubHost } from "../../shared/outbound/github-credential.ts";
import type {
  Called,
  GitHubCall,
  githubFetchTransport,
} from "../../shared/outbound/github-fetch.ts";
import { parsePull } from "../../skills/drive-pr/scripts/lib/merge-facts.ts";
import type { HeadCheck } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import {
  immediatelyMergeable,
  type MergeIdentity,
  type MergeMethod,
} from "./merge-policy.ts";
import { ghJson } from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import {
  type AppDependencies,
  type AppInstallation,
  mergeApp,
  productionAppDependencies,
  refused,
} from "./merge-transport-app.ts";
import {
  protectionReader,
  verifyProtection,
} from "./merge-transport-protection.ts";
import { writeMerge } from "./merge-transport-write.ts";
import { ended, secondsLeft, type TickBound } from "./sources/bounded.ts";
import type { RepoTarget } from "./types.ts";

const TIMEOUT_MS = 30_000;
const CHECK_PAGE_SIZE = 100;
/** How old the earliest admission read may be when the merge is sent. */
export const MERGE_EVIDENCE_MAX_AGE_MS = 60_000;

const CURRENT_PULL = `query JigMergeTarget($owner: String!, $repo: String!, $pr: Int!) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    defaultBranchRef { name target { oid } }
    pullRequest(number: $pr) {
      id number state headRefOid baseRefName isCrossRepository isDraft
      body mergeable mergeStateStatus reviewDecision
      labels(first: 100) { totalCount nodes { name } }
      reviewThreads(first: 100) { totalCount nodes { isResolved } }
      closingIssuesReferences(first: 50) {
        pageInfo { hasNextPage }
        nodes { number repository { nameWithOwner } }
      }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: ${CHECK_PAGE_SIZE}) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on CheckRun {
            databaseId name status conclusion startedAt completedAt
            isRequired(pullRequestNumber: $pr) checkSuite { app { slug } }
          }
          ... on StatusContext { context state isRequired(pullRequestNumber: $pr) }
        }
      } } } } }
      autoMergeRequest { enabledAt }
      isMergeQueueEnabled isInMergeQueue
    }
  }
}`;

export interface CertifiedMergeRequest {
  nodeId: string;
  pr: number;
  head: string;
  base: { name: string; head: string };
  labels: readonly string[];
  checks: readonly HeadCheck[];
  closing: ReadonlyArray<{ number: number; repository: string }>;
  body: string;
  method: MergeMethod;
  /** Whether the complete admitted change touches Actions workflows; defaults to false. */
  workflowChanges?: boolean;
}

interface Merged {
  mergeCommit: string;
}

export type CertifiedMergeOutcome =
  | { ok: true; value: Merged }
  | {
      ok: false;
      failure: OutboundFailure;
      stage: "preflight" | "stale" | "merge" | "verify";
    };

export interface MergeTransportDependencies extends AppDependencies {
  readProtection: (path: string) => Promise<Called<unknown>>;
  readCurrent: typeof readCurrent;
}

/** Final read uses the host account to see legacy statuses and issues; only the App can send the merge. */
async function readCurrent(
  repo: RepoTarget,
  pr: number,
  bound: TickBound,
): Promise<Called<unknown>> {
  if (ended(bound))
    return refused(
      "unreachable",
      "the deadline passed before the final pull request read",
    );
  const [owner, name] = repo.slug.split("/");
  const result = await ghJson(
    [
      "api",
      "graphql",
      "--hostname",
      "github.com",
      "-f",
      `query=${CURRENT_PULL}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `repo=${name}`,
      "-F",
      `pr=${pr}`,
    ],
    "the final pull request evidence for delegated merge",
    repo.path,
    secondsLeft(bound),
    repo.slug,
  );
  if (!result.ok) {
    const failure = outboundOf(result.failure);
    return failure === null
      ? refused("invalid", result.failure.reason)
      : { ok: false, failure };
  }
  if (
    !isRecord(result.value) ||
    result.value.errors !== undefined ||
    !isRecord(result.value.data)
  )
    return refused(
      "invalid",
      "GitHub did not return complete final evidence for delegated merge",
    );
  return ok(result.value.data);
}

function nodesOf(connection: unknown): readonly unknown[] | null {
  return isRecord(connection) &&
    Array.isArray(connection.nodes) &&
    connection.nodes.length === connection.totalCount
    ? connection.nodes
    : null;
}

function sameLabels(value: unknown, expected: readonly string[]): boolean {
  const labels = nodesOf(value);
  if (labels === null || labels.length !== expected.length) return false;
  const names = new Set(
    labels.map((label) => (isRecord(label) ? label.name : null)),
  );
  return expected.every((name) => names.has(name));
}

function threadsResolved(value: unknown): boolean {
  return (
    nodesOf(value)?.every(
      (thread) => isRecord(thread) && thread.isResolved === true,
    ) === true
  );
}

function completePage(value: unknown): readonly unknown[] | null {
  return isRecord(value) &&
    isRecord(value.pageInfo) &&
    value.pageInfo.hasNextPage === false &&
    Array.isArray(value.nodes)
    ? value.nodes
    : null;
}

function sameClosing(
  value: unknown,
  expected: CertifiedMergeRequest["closing"],
): boolean {
  const links = completePage(value);
  if (links === null || links.length !== expected.length) return false;
  const keys = new Set(
    links.map((link) =>
      isRecord(link) &&
      typeof link.number === "number" &&
      isRecord(link.repository) &&
      typeof link.repository.nameWithOwner === "string"
        ? `${link.repository.nameWithOwner.toLowerCase()}#${link.number}`
        : null,
    ),
  );
  return expected.every((link) =>
    keys.has(`${link.repository.toLowerCase()}#${link.number}`),
  );
}

function checkKey(check: HeadCheck): string {
  return JSON.stringify([
    check.name,
    check.app,
    check.required,
    check.state,
    check.id,
    check.startedAt,
    check.completedAt,
  ]);
}

function sameChecks(
  pull: Record<string, unknown>,
  target: CertifiedMergeRequest,
): boolean {
  const commits = pull.commits;
  if (
    !isRecord(commits) ||
    !Array.isArray(commits.nodes) ||
    commits.nodes.length !== 1
  )
    return false;
  const node: unknown = commits.nodes[0];
  const commit = isRecord(node) ? node.commit : undefined;
  if (
    !isRecord(commit) ||
    commit.oid !== target.head ||
    !isRecord(commit.statusCheckRollup)
  )
    return false;
  const contexts = completePage(commit.statusCheckRollup.contexts);
  if (contexts === null || contexts.length !== target.checks.length)
    return false;
  const facts = parsePull(pull, { merge: false, squash: false, rebase: false });
  if (facts === null || facts.checks.length !== contexts.length) return false;
  const alphabetical = (a: string, b: string) => a.localeCompare(b);
  const actualChecks = facts.checks.map(checkKey).sort(alphabetical);
  return target.checks
    .map(checkKey)
    .sort(alphabetical)
    .every((check, index) => check === actualChecks[index]);
}

function sameDefaultBranch(
  value: unknown,
  base: CertifiedMergeRequest["base"],
): boolean {
  return (
    isRecord(value) &&
    value.name === base.name &&
    isRecord(value.target) &&
    value.target.oid === base.head
  );
}

function stillAtCertifiedHead(
  pr: Record<string, unknown>,
  repo: RepoTarget,
  target: CertifiedMergeRequest,
): boolean {
  return (
    pr.id === target.nodeId &&
    pr.number === target.pr &&
    pr.state === "OPEN" &&
    pr.headRefOid === target.head &&
    pr.baseRefName === repo.defaultBranch &&
    pr.isDraft === false &&
    pr.isCrossRepository === false
  );
}

function openForDirectMerge(pr: Record<string, unknown>): boolean {
  return (
    pr.mergeable === "MERGEABLE" &&
    typeof pr.mergeStateStatus === "string" &&
    immediatelyMergeable(pr.mergeStateStatus) &&
    (pr.reviewDecision === null || pr.reviewDecision === "APPROVED") &&
    pr.autoMergeRequest === null &&
    pr.isMergeQueueEnabled === false &&
    pr.isInMergeQueue === false
  );
}

function latestTarget(
  data: unknown,
  repo: RepoTarget,
  target: CertifiedMergeRequest,
): boolean {
  const source = isRecord(data) ? data.repository : undefined;
  if (!isRecord(source)) return false;
  const pr = source.pullRequest;
  return (
    typeof source.nameWithOwner === "string" &&
    source.nameWithOwner.toLowerCase() === repo.slug.toLowerCase() &&
    sameDefaultBranch(source.defaultBranchRef, target.base) &&
    isRecord(pr) &&
    stillAtCertifiedHead(pr, repo, target) &&
    pr.body === target.body &&
    sameLabels(pr.labels, target.labels) &&
    sameClosing(pr.closingIssuesReferences, target.closing) &&
    sameChecks(pr, target) &&
    threadsResolved(pr.reviewThreads) &&
    openForDirectMerge(pr)
  );
}

interface MergeHooks {
  /** The start of the earliest read the admission used. */
  admissionReadStartedAt: number;
  /** Recheck mutable tracker and drive evidence after the App and protection reads. */
  verifyEvidence?: (signal: AbortSignal) => Promise<string | null>;
  /** Persist the attempt immediately before the forge write. */
  recordIntent: (appLogin: string) => boolean;
}

const positiveId = (value: number): boolean =>
  Number.isSafeInteger(value) && value > 0;

const UNREAD_REQUEST =
  "the certified merge target or App identity does not read";

/** The forge, repository and App a merge may reach the App for: checked before any App access. */
function validAuthorityTarget(
  repo: RepoTarget,
  identity: MergeIdentity,
): boolean {
  return (
    githubHost() === "github.com" &&
    /^[a-z0-9][a-z0-9-]*\/[a-z0-9._-]+$/i.test(repo.slug) &&
    ![".", ".."].includes(repo.slug.split("/")[1] ?? "") &&
    [identity.appId, identity.installationId].every(positiveId)
  );
}

function validRequest(
  repo: RepoTarget,
  identity: MergeIdentity,
  target: CertifiedMergeRequest,
): boolean {
  return (
    validAuthorityTarget(repo, identity) &&
    positiveId(target.pr) &&
    [target.head, target.base.head].every((head) =>
      /^[0-9a-f]{40}$/i.test(head),
    ) &&
    target.base.name === repo.defaultBranch &&
    target.nodeId.trim() !== "" &&
    (target.workflowChanges === undefined ||
      typeof target.workflowChanges === "boolean") &&
    ["merge", "squash", "rebase"].includes(target.method)
  );
}

async function verifyCurrent(
  repo: RepoTarget,
  target: CertifiedMergeRequest,
  bound: TickBound,
  verifyEvidence: MergeHooks["verifyEvidence"],
  read: typeof readCurrent,
): Promise<Called<void>> {
  const reason = await verifyEvidence?.(bound.signal);
  if (typeof reason === "string") return refused("invalid", reason);
  const current = await read(repo, target.pr, bound);
  if (!current.ok) return current;
  return latestTarget(current.value, repo, target)
    ? ok(undefined)
    : refused(
        "invalid",
        "the pull request or its default base changed, or the pull request no longer meets the final merge checks",
      );
}

function preflight(failure: OutboundFailure): CertifiedMergeOutcome {
  return { ok: false, stage: "preflight", failure };
}

/** GitHub pins the head. All other reads must fit in the admission window. */
export async function mergeAtCertifiedHead(
  repo: RepoTarget,
  identity: MergeIdentity,
  target: CertifiedMergeRequest,
  bound: TickBound | undefined,
  hooks: MergeHooks,
  dependencies?: MergeTransportDependencies,
): Promise<CertifiedMergeOutcome> {
  if (!validRequest(repo, identity, target))
    return preflight(refused("invalid", UNREAD_REQUEST).failure);

  // The final comparison reads one page. Refuse a larger admitted rollup before minting App credentials.
  if (target.checks.length > CHECK_PAGE_SIZE)
    return preflight(
      refused(
        "invalid",
        `delegated merge supports at most ${CHECK_PAGE_SIZE} check contexts on the certified head`,
      ).failure,
    );

  const deps = dependencies ?? productionAppDependencies();
  const { admissionReadStartedAt } = hooks;
  if (
    !Number.isFinite(admissionReadStartedAt) ||
    admissionReadStartedAt > deps.now()
  )
    return preflight(
      refused("invalid", "the admission read start time does not read").failure,
    );
  const stale = refused(
    "unreachable",
    "delegated merge evidence exceeded the 60-second admission window",
  );
  const expired = () =>
    deps.now() - admissionReadStartedAt >= MERGE_EVIDENCE_MAX_AGE_MS;
  if (expired()) return { ...stale, stage: "stale" };
  const call = mergeCall(repo.slug, deps.now, bound);
  const finalBound = { deadline: call.deadlineAt, signal: call.signal };
  const app = await authorizedApp(
    repo,
    identity,
    call,
    deps,
    target.workflowChanges ?? false,
    dependencies?.readProtection,
  );
  if (!app.ok) return preflight(app.failure);

  const current = await verifyCurrent(
    repo,
    target,
    finalBound,
    hooks.verifyEvidence,
    dependencies?.readCurrent ?? readCurrent,
  );
  if (!current.ok) return preflight(current.failure);
  return sendAdmittedMerge(
    app.value,
    target,
    call,
    () => mergeCall(repo.slug, deps.now, bound),
    hooks.recordIntent,
    deps.now,
    expired,
    stale.failure,
  );
}

/** The App's eligibility, then the default branch's protection against it: what a merge reads before its write. */
async function authorizedApp(
  repo: RepoTarget,
  identity: MergeIdentity,
  call: GitHubCall & { repository: string },
  deps: AppDependencies,
  workflowChanges: boolean,
  readProtection: MergeTransportDependencies["readProtection"] | undefined,
): Promise<Called<AppInstallation>> {
  const app = await mergeApp(repo.slug, identity, call, deps, workflowChanges);
  if (!app.ok) return app;
  const protections = await verifyProtection(
    repo,
    identity.appId,
    app.value.login,
    readProtection ??
      protectionReader(repo, {
        deadline: call.deadlineAt,
        signal: call.signal,
      }),
  );
  return protections.ok ? app : protections;
}

/**
 * Whether the configured App and the default branch's protection would let
 * the App merge: the reads a merge makes before its write, and no write.
 */
export async function checkMergeAuthority(
  repo: RepoTarget,
  identity: MergeIdentity,
  workflowChanges: boolean,
  bound: TickBound | undefined,
  dependencies?: AppDependencies &
    Partial<Pick<MergeTransportDependencies, "readProtection">>,
): Promise<Called<void>> {
  if (!validAuthorityTarget(repo, identity))
    return refused("invalid", UNREAD_REQUEST);
  const deps = dependencies ?? productionAppDependencies();
  const call = mergeCall(repo.slug, deps.now, bound);
  const app = await authorizedApp(
    repo,
    identity,
    call,
    deps,
    workflowChanges,
    dependencies?.readProtection,
  );
  return app.ok ? ok(undefined) : app;
}

function mergeCall(
  repository: string,
  now: () => number,
  bound: TickBound | undefined,
): GitHubCall & { repository: string } {
  const started = now();
  const deadlineAt = Math.min(
    started + TIMEOUT_MS,
    bound?.deadline ?? Infinity,
  );
  const timeout = AbortSignal.timeout(Math.max(0, deadlineAt - started));
  return {
    deadlineAt,
    signal:
      bound === undefined ? timeout : AbortSignal.any([bound.signal, timeout]),
    repository,
  };
}

async function sendAdmittedMerge(
  app: { login: string; transport: ReturnType<typeof githubFetchTransport> },
  target: CertifiedMergeRequest,
  call: GitHubCall & { repository: string },
  observe: () => GitHubCall,
  recordIntent: MergeHooks["recordIntent"],
  now: () => number,
  expired: () => boolean,
  stale: OutboundFailure,
): Promise<CertifiedMergeOutcome> {
  const deadlinePassed = () => call.signal.aborted || now() >= call.deadlineAt;
  const tooLate = refused(
    "unreachable",
    "the deadline passed before the merge could be sent",
  ).failure;
  if (deadlinePassed()) return preflight(tooLate);
  let intentRefused = false;
  let evidenceExpired = false;
  const merged = await writeMerge(
    app.transport,
    target,
    call.repository,
    call,
    observe,
    () => {
      evidenceExpired = expired();
      if (evidenceExpired) return stale;
      intentRefused = !recordIntent(app.login);
      if (intentRefused)
        return refused("invalid", "delegated merge intent was refused").failure;
      evidenceExpired = expired();
      if (evidenceExpired) return stale;
      return deadlinePassed() ? tooLate : null;
    },
  );
  if (evidenceExpired) return { ok: false, failure: stale, stage: "stale" };
  if (!merged.ok && intentRefused) return preflight(merged.failure);
  return merged;
}
