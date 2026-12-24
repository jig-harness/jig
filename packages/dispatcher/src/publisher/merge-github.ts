import { DEFAULT_HOLD_LABELS } from "@jig/protocol/hold-labels";
import {
  checkPageEvidence,
  MAX_PULL_READ_REQUESTS,
  MERGE_SEND_QUERY,
  mergeReadFingerprint,
  type PullCheckPage,
  pullCheckReplay,
} from "@jig/protocol/merge-readiness";
import type {
  PublisherMergeReply,
  PublisherMergeRequest,
} from "@jig/protocol/contract";
import {
  type Answer,
  fileOf,
  type Json,
  nodes,
  record,
  sha,
} from "./merge-answers.ts";
import { closingWait } from "./merge-closes.ts";

export type Target = Extract<
  PublisherMergeReply["payload"],
  { step: "prepare" }
>["target"];
type Settlement = Extract<
  PublisherMergeRequest["payload"],
  { step: "settle" }
>["outcome"];
interface Github {
  readonly api: string;
  /** The token of a repository's owner. Each request about a target sends the
   * one for the target's own repository. */
  readonly token: (repo: string) => string;
  /** Reads the issues that a merge closes, which the merge App may not. The
   * publisher's own token when `identity` is `publisher`. */
  readonly issueToken?: (repo: string) => string;
  readonly identity: "app" | "publisher";
  readonly fetch?: typeof fetch;
  /** Methods already sent in this publisher process, preserved across ticks. */
  readonly sentMethods?: Map<string, MergeMethod>;
}
export type MergeMethod = "merge" | "squash";
export interface MergeChoice {
  readonly method: MergeMethod;
  readonly title?: string;
}
export interface AllowedMethods {
  readonly merge: boolean;
  readonly squash: boolean;
}
type Inspection =
  | {
      readonly kind: "ready";
      readonly evidence: string;
      readonly method: MergeMethod;
      readonly allowed: AllowedMethods;
      readonly title?: string;
    }
  | { readonly kind: "access-ended" }
  /** `code` names why the merge waits for the Hub and the page; `reason` says
   * in plain words why no merge method can be used. */
  | {
      readonly kind: "waiting";
      readonly code: MergeWaitCode;
      readonly reason?: string;
    };

/** Why a publisher leaves a merge waiting. The dashboard has a sentence for
 * each; it names the host for a code it does not know. */
type MergeWaitCode =
  | "github-unread"
  | "permission-unread"
  | "rules-unread"
  | "not-open"
  | "draft"
  | "conflict"
  | "github-computing"
  | "rules-blocked"
  | "moved"
  | "threads-open"
  | "hold-label"
  | "method-unreadable"
  | "methods-unknown"
  | "method-not-allowed"
  | "no-method"
  | "issue-unread"
  | "operator-steps";

const waiting = (code: MergeWaitCode, reason?: string): Inspection => ({
  kind: "waiting",
  code,
  ...(reason === undefined ? {} : { reason }),
});

const branchPath = (name: string) =>
  name.split("/").map(encodeURIComponent).join("/");
const BYTES = 1024 * 1024;
// The recheck carries up to 19 pages in one answer, like the Hub reader.
const CHECK_REPLAY_BYTES = 16 * BYTES;
const RULES_PAGE = 100;

async function responseBody(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}

function githubRequest(options: Github, repo: string) {
  return async (
    url: string,
    method = "GET",
    data?: object,
    cancellation?: AbortSignal,
    maxBytes = BYTES,
  ): Promise<Answer> => {
    try {
      const response = await (options.fetch ?? fetch)(url, {
        method,
        redirect: "error",
        keepalive: false,
        signal: cancellation
          ? AbortSignal.any([cancellation, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${options.token(repo)}`,
          "Content-Type": "application/json",
          "User-Agent": "jig-dispatcher",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
      if (!response.ok) await response.body?.cancel();
      return {
        status: response.status,
        body: response.ok ? await responseBody(response, maxBytes) : undefined,
      };
    } catch {
      return { status: 0, body: undefined };
    }
  };
}

const mergeStateAllowed = (state: unknown, identity: Github["identity"]) =>
  state === "CLEAN" ||
  (identity === "app" && (state === "UNSTABLE" || state === "HAS_HOOKS"));

function cleanPull(
  body: unknown,
  target: Target,
  identity: Github["identity"],
) {
  const envelope = record(body);
  if (envelope.errors !== undefined) return "github-unread";
  const repo = record(record(envelope.data).repository);
  const pull = record(repo.pullRequest);
  if (
    String(repo.databaseId) !== target.repositoryId ||
    String(repo.nameWithOwner).toLowerCase() !== target.repo ||
    pull.number !== target.prNumber
  )
    return "github-unread";
  if (pull.state !== "OPEN") return "not-open";
  if (pull.isDraft !== false) return "draft";
  if (
    pull.headRefOid !== target.headSha ||
    pull.baseRefName !== target.baseRef ||
    record(record(pull.baseRef).target).oid !== target.baseSha
  )
    return "moved";
  if (pull.mergeable === "CONFLICTING") return "conflict";
  if (pull.mergeable !== "MERGEABLE") return "github-computing";
  if (!mergeStateAllowed(pull.mergeStateStatus, identity))
    return "rules-blocked";
  return pull;
}

const asObject = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;

interface ConnectionPage {
  readonly connection: Json;
  readonly nodes: readonly unknown[];
  readonly next: string | null;
}

function connectionPage(value: unknown): ConnectionPage | undefined {
  const connection = asObject(value);
  if (!connection || !Array.isArray(connection.nodes)) return undefined;
  const { nodes } = connection;
  const page = asObject(connection.pageInfo);
  if (!page) return undefined;
  if (page.hasNextPage === false) return { connection, nodes, next: null };
  return page.hasNextPage === true &&
    typeof page.endCursor === "string" &&
    page.endCursor
    ? { connection, nodes, next: page.endCursor }
    : undefined;
}

class ConnectionPages {
  readonly #nodes: unknown[] = [];
  readonly #seen = new Set<string>();
  readonly #pages = new Map<string | null, Json>();
  #last: ConnectionPage;

  constructor(first: ConnectionPage) {
    this.#last = first;
    this.#keep(null, first);
  }

  get next() {
    return this.#last.next;
  }

  get combined() {
    return { ...this.#last.connection, nodes: this.#nodes };
  }

  #keep(cursor: string | null, page: ConnectionPage) {
    this.#pages.set(cursor, page.connection);
    this.#last = page;
    this.#nodes.push(...page.nodes);
    if (page.next) this.#seen.add(page.next);
  }

  advance(value: unknown): boolean {
    if (!this.next) return true;
    const page = connectionPage(value);
    if (!page || (page.next && this.#seen.has(page.next))) return false;
    this.#keep(this.next, page);
    return true;
  }

  checkPages(): PullCheckPage[] {
    return Array.from(this.#pages, ([cursor, contexts]) => ({
      ref: "headRef",
      cursor,
      contexts,
    }));
  }
}

const headTarget = (pull: Json) => record(record(pull.headRef).target);
const headContexts = (pull: Json) =>
  record(headTarget(pull).statusCheckRollup).contexts;

function sameFirstCheckPage(first: Json, later: Json): boolean {
  const rollup = headTarget(first).statusCheckRollup;
  if (rollup === null || rollup === undefined)
    return headTarget(later).statusCheckRollup === rollup;
  return (
    checkPageEvidence(headContexts(first)) ===
    checkPageEvidence(headContexts(later))
  );
}

function pageCore(pull: Json) {
  return JSON.stringify([
    pull.number,
    pull.state,
    pull.isDraft,
    pull.headRefOid,
    headTarget(pull).oid,
    pull.headRefName,
    asObject(pull.headRepository)?.databaseId,
    pull.baseRefOid,
    pull.baseRefName,
    asObject(asObject(pull.baseRef)?.target)?.oid,
    pull.updatedAt,
    pull.mergeable,
    pull.mergeStateStatus,
  ]);
}

function mergePage(body: unknown) {
  const envelope = asObject(body);
  if (!envelope || envelope.errors !== undefined) return undefined;
  const data = asObject(envelope.data);
  const repo = asObject(data?.repository);
  const pull = asObject(repo?.pullRequest);
  return data && repo && pull ? { envelope, data, repo, pull } : undefined;
}

type MergePage = NonNullable<ReturnType<typeof mergePage>>;
type RequestMergePage = (
  variables: Readonly<Record<string, unknown>>,
  query: string,
  maxBytes?: number,
) => Promise<Answer>;

async function recheckMergePages(
  first: MergePage,
  checks: ConnectionPages | undefined,
  requests: number,
  request: RequestMergePage,
): Promise<boolean> {
  const pages = checks?.checkPages() ?? [];
  if (pages.length < 2) return true;
  if (requests >= MAX_PULL_READ_REQUESTS) return false;
  const replay = pullCheckReplay(first.pull, pages);
  const answer = await request(
    replay.variables,
    replay.query,
    CHECK_REPLAY_BYTES,
  );
  const later = mergePage(answer.body);
  return (
    answer.status === 200 &&
    later?.repo.databaseId === first.repo.databaseId &&
    later?.repo.nameWithOwner === first.repo.nameWithOwner &&
    replay.compare(later?.pull) === "same"
  );
}

function withMergePages(
  { envelope, data, repo, pull }: MergePage,
  threads: ConnectionPages,
  checks: ConnectionPages | undefined,
): Answer {
  const target = headTarget(pull);
  const headRef = checks
    ? {
        ...record(pull.headRef),
        target: {
          ...target,
          statusCheckRollup: {
            ...record(target.statusCheckRollup),
            contexts: checks.combined,
          },
        },
      }
    : pull.headRef;
  return {
    status: 200,
    body: {
      ...envelope,
      data: {
        ...data,
        repository: {
          ...repo,
          pullRequest: { ...pull, headRef, reviewThreads: threads.combined },
        },
      },
    },
  };
}

async function gatherMergePages(
  first: MergePage,
  threads: ConnectionPages,
  checks: ConnectionPages | undefined,
  request: RequestMergePage,
): Promise<Answer> {
  const core = pageCore(first.pull);
  let requests = 1;
  for (; requests < MAX_PULL_READ_REQUESTS; requests += 1) {
    const checkCursor = checks?.next;
    if (!threads.next && !checkCursor) break;
    const answer = await request(
      {
        ...(threads.next ? { threads: threads.next } : {}),
        ...(checkCursor ? { checks: checkCursor } : {}),
      },
      MERGE_SEND_QUERY,
    );
    const later = mergePage(answer.body);
    if (
      answer.status !== 200 ||
      !later ||
      later.repo.databaseId !== first.repo.databaseId ||
      later.repo.nameWithOwner !== first.repo.nameWithOwner ||
      pageCore(later.pull) !== core ||
      (!checkCursor && !sameFirstCheckPage(first.pull, later.pull)) ||
      !threads.advance(later.pull.reviewThreads) ||
      checks?.advance(headContexts(later.pull)) === false
    )
      return { status: answer.status, body: undefined };
  }
  if (threads.next || checks?.next) return { status: 200, body: undefined };
  return (await recheckMergePages(first, checks, requests, request))
    ? withMergePages(first, threads, checks)
    : { status: 200, body: undefined };
}

/** Read the checks and review threads needed for the same fingerprint the Hub
 * recorded. Each page must still describe the original comparison. */
async function readMergePull(
  first: Answer,
  request: RequestMergePage,
): Promise<Answer> {
  const page = mergePage(first.body);
  if (!page) return first;
  const threads = connectionPage(page.pull.reviewThreads);
  const rollup = headTarget(page.pull).statusCheckRollup;
  const checks = connectionPage(headContexts(page.pull));
  if (!threads || (rollup !== null && rollup !== undefined && !checks))
    return first;
  if (!threads.next && !checks?.next) return first;
  return await gatherMergePages(
    page,
    new ConnectionPages(threads),
    checks && new ConnectionPages(checks),
    request,
  );
}

/** Which merge methods one branch rule allows, or undefined when unreadable. */
function ruleAllowance(raw: unknown): AllowedMethods | undefined {
  const entry = asObject(raw);
  if (!entry || typeof entry.type !== "string") return undefined;
  if (entry.type === "required_linear_history")
    return { merge: false, squash: true };
  if (entry.type !== "pull_request") return { merge: true, squash: true };
  const params =
    entry.parameters === undefined ? {} : asObject(entry.parameters);
  if (!params) return undefined;
  const methods = params.allowed_merge_methods;
  if (methods === undefined) return { merge: true, squash: true };
  if (!Array.isArray(methods)) return undefined;
  return {
    merge: methods.includes("merge"),
    squash: methods.includes("squash"),
  };
}

/** Which merge methods every `pull_request` and `required_linear_history`
 * branch rule allows, or undefined when any rule entry cannot be read. */
function rulesetMethods(rules: readonly unknown[]): AllowedMethods | undefined {
  let merge = true;
  let squash = true;
  for (const raw of rules) {
    const allowed = ruleAllowance(raw);
    if (!allowed) return undefined;
    merge = merge && allowed.merge;
    squash = squash && allowed.squash;
  }
  return { merge, squash };
}

function methodFromYaml(
  text: string,
):
  | { readonly ok: true; readonly method?: MergeMethod }
  | { readonly ok: false } {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false };
    throw error;
  }
  const root = asObject(parsed);
  if (!root) return { ok: false };
  if (root.pull_requests === undefined) return { ok: true };
  const pulls = asObject(root.pull_requests);
  if (!pulls) return { ok: false };
  if (pulls.merge === undefined) return { ok: true };
  const merge = asObject(pulls.merge);
  if (!merge) return { ok: false };
  if (merge.method === undefined) return { ok: true };
  return merge.method === "merge" || merge.method === "squash"
    ? { ok: true, method: merge.method }
    : { ok: false };
}

/** The repository's own choice from `.config/jig.yaml` on the base branch, or
 * `{ ok: false }` when the file is unreadable or names an unsupported method. */
function configuredMethod(
  baseTarget: Json,
):
  | { readonly ok: true; readonly method?: MergeMethod }
  | { readonly ok: false } {
  const file = fileOf(baseTarget);
  if (!file) return { ok: false };
  return file.text === undefined ? { ok: true } : methodFromYaml(file.text);
}

/** The text of that file in a comparison that is ready, undefined without one. */
function policyText(body: unknown): string | undefined {
  const { pullRequest } = record(record(record(body).data).repository);
  const { file } = record(record(record(pullRequest).baseRef).target);
  const { text } = record(record(file).object);
  return typeof text === "string" ? text : undefined;
}

const METHOD =
  "`pull_requests.merge.method` in .config/jig.yaml on the base branch";

/** Decide the merge method before sending. A method must be allowed by both
 * the repository settings and every applicable branch rule. */
function chooseMethod(
  repo: Json,
  ruleset: AllowedMethods,
  configured: ReturnType<typeof configuredMethod>,
):
  | { readonly method: MergeMethod; readonly allowed: AllowedMethods }
  | { readonly code: MergeWaitCode; readonly reason: string } {
  if (!configured.ok)
    return {
      code: "method-unreadable",
      reason: `Nothing was merged: ${METHOD} is not merge or squash, or the file cannot be read`,
    };
  if (
    typeof repo.mergeCommitAllowed !== "boolean" ||
    typeof repo.squashMergeAllowed !== "boolean"
  )
    return {
      code: "methods-unknown",
      reason:
        "Nothing was merged: GitHub did not say which merge methods the repository allows",
    };
  const allowed: AllowedMethods = {
    merge: repo.mergeCommitAllowed && ruleset.merge,
    squash: repo.squashMergeAllowed && ruleset.squash,
  };
  const wanted = configured.method ?? (allowed.merge ? "merge" : "squash");
  if (allowed[wanted]) return { method: wanted, allowed };
  return {
    code: configured.method ? "method-not-allowed" : "no-method",
    reason: configured.method
      ? `Nothing was merged: ${METHOD} asks for ${wanted}, which the repository or a branch rule does not allow`
      : "Nothing was merged: the repository and its branch rules allow neither a merge commit nor a squash",
  };
}

function readyInspection(
  value: unknown,
  target: Target,
  identity: Github["identity"],
  ruleset: AllowedMethods,
): Inspection {
  const pull = cleanPull(value, target, identity);
  if (typeof pull === "string") return waiting(pull);
  const repo = record(record(record(value).data).repository);
  const head = record(record(pull.headRef).target);
  const baseTarget = record(record(pull.baseRef).target);
  const threads = nodes(pull.reviewThreads);
  const labels = nodes(pull.labels);
  const checks =
    head.statusCheckRollup === null
      ? []
      : nodes(record(head.statusCheckRollup).contexts);
  const chosen = chooseMethod(repo, ruleset, configuredMethod(baseTarget));
  if (head.oid !== target.headSha) return waiting("moved");
  if (
    !threads ||
    !labels ||
    !checks ||
    threads.length !== record(pull.reviewThreads).totalCount
  )
    return waiting("github-unread");
  if (threads.some((item) => record(item).isResolved !== true))
    return waiting("threads-open");
  if (
    labels.some((label) =>
      DEFAULT_HOLD_LABELS.includes(String(record(label).name)),
    )
  )
    return waiting("hold-label");
  if ("reason" in chosen) return waiting(chosen.code, chosen.reason);
  const title =
    typeof pull.title === "string"
      ? pull.title.replace(/\s+/g, " ").trim()
      : "";
  return {
    kind: "ready",
    evidence: mergeReadFingerprint(pull),
    method: chosen.method,
    allowed: chosen.allowed,
    ...(title ? { title } : {}),
  };
}

function bypassEmpty(value: unknown) {
  const bypass = record(value);
  return ["apps", "teams", "users"].every(
    (key) => Array.isArray(bypass[key]) && bypass[key].length === 0,
  );
}

/** Whether the rulesets require every check that classic protection requires,
 * from the same App. Who may bypass the classic rules is not readable without
 * access to Administration, but the checks they require are. */
async function coversClassicChecks(
  request: ReturnType<typeof githubRequest>,
  branch: string,
  rules: readonly Json[],
  signal?: AbortSignal,
) {
  const { status, body } = await request(branch, "GET", undefined, signal);
  const { protection } = record(body);
  const { checks } = record(record(protection).required_status_checks);
  if (status !== 200 || !Array.isArray(checks)) return false;
  const held = rules.flatMap(({ type, parameters }) => {
    const { required_status_checks: required } = record(parameters);
    return type === "required_status_checks" && Array.isArray(required)
      ? required.map(record)
      : [];
  });
  return checks.map(record).every(({ context, app_id: app }) =>
    held.some(
      (check) =>
        check.context === context &&
        // Without an App, classic protection takes the check from any.
        ((app ?? null) === null || check.integration_id === app),
    ),
  );
}

/** Whether rulesets hold this App back on the branch: at least one requires a
 * pull request, the App may bypass none that applies, and no required check is
 * left to classic protection. GitHub answers `current_user_can_bypass` for the
 * token that asks. */
async function rulesetGuard(
  request: ReturnType<typeof githubRequest>,
  repo: string,
  branch: string,
  rules: readonly unknown[],
  signal?: AbortSignal,
) {
  const entries = rules.map(record);
  // A full page may hide another rule.
  if (
    entries.length === RULES_PAGE ||
    !entries.some(({ type }) => type === "pull_request")
  )
    return false;
  const ids = [...new Set(entries.map((rule) => rule.ruleset_id))];
  const held = await Promise.all(
    ids.map(async (id) => {
      if (!Number.isSafeInteger(id)) return false;
      const { status, body } = await request(
        `${repo}/rulesets/${String(id)}`,
        "GET",
        undefined,
        signal,
      );
      const ruleset = record(body);
      return (
        status === 200 &&
        ruleset.id === id &&
        ruleset.enforcement === "active" &&
        ruleset.current_user_can_bypass === "never"
      );
    }),
  );
  return (
    held.every(Boolean) &&
    (await coversClassicChecks(
      request,
      `${repo}/branches/${branchPath(branch)}`,
      entries,
      signal,
    ))
  );
}

/** Active branch rules returned by GitHub, or undefined when unreadable or cut
 * short at the page limit. */
async function branchRules(
  request: ReturnType<typeof githubRequest>,
  repo: string,
  branch: string,
  signal?: AbortSignal,
): Promise<readonly unknown[] | undefined> {
  const rules = await request(
    `${repo}/rules/branches/${branchPath(branch)}?per_page=${RULES_PAGE}`,
    "GET",
    undefined,
    signal,
  );
  return rules.status === 200 &&
    Array.isArray(rules.body) &&
    rules.body.length < RULES_PAGE
    ? rules.body
    : undefined;
}

/** Whether GitHub's own rules hold this App back on the branch, and which merge
 * methods its active `pull_request` rules allow. A missing or unreadable rule
 * does not establish a guard. */
async function branchGuard(
  request: ReturnType<typeof githubRequest>,
  repo: string,
  branch: string,
  signal?: AbortSignal,
): Promise<AllowedMethods | undefined> {
  const rules = await branchRules(request, repo, branch, signal);
  if (!rules) return undefined;
  if (rules.length) {
    return (await rulesetGuard(request, repo, branch, rules, signal))
      ? rulesetMethods(rules)
      : undefined;
  }
  // Classic protection is readable only with access to Administration.
  const protection = await request(
    `${repo}/branches/${branchPath(branch)}/protection`,
    "GET",
    undefined,
    signal,
  );
  const policy = record(protection.body);
  const reviews = record(policy.required_pull_request_reviews);
  const linear = record(policy.required_linear_history).enabled === true;
  return protection.status === 200 &&
    record(policy.enforce_admins).enabled === true &&
    bypassEmpty(reviews.bypass_pull_request_allowances)
    ? { merge: !linear, squash: true }
    : undefined;
}

/** Which merge methods active branch rulesets allow for a publisher identity. */
async function publisherRules(
  request: ReturnType<typeof githubRequest>,
  repo: string,
  branch: string,
  signal?: AbortSignal,
): Promise<AllowedMethods | undefined> {
  const rules = await branchRules(request, repo, branch, signal);
  return rules ? rulesetMethods(rules) : undefined;
}

async function appGuards(
  options: Github,
  request: ReturnType<typeof githubRequest>,
  target: Target,
  signal?: AbortSignal,
): Promise<AllowedMethods | undefined> {
  const installation = await request(
    `${options.api}/installation/repositories?per_page=100`,
    "GET",
    undefined,
    signal,
  );
  if (installation.status !== 200) return undefined;
  const { repositories, total_count: total } = record(installation.body);
  if (
    !Array.isArray(repositories) ||
    repositories.length !== total ||
    !repositories.some(
      (repo) => String(record(repo).id) === target.repositoryId,
    )
  )
    return undefined;
  return await branchGuard(
    request,
    `${options.api}/repos/${target.repo}`,
    target.baseRef,
    signal,
  );
}

const trailer = (target: Target) =>
  `Merge-requested-by: ${target.forgeLogin}\nMerge-request-id: ${target.requestId}`;

const commitTitle = (target: Target, choice: MergeChoice) => {
  if (choice.method === "squash") {
    const clean = choice.title?.replace(/\s+/g, " ").trim();
    if (clean)
      return clean.endsWith(`(#${target.prNumber})`)
        ? clean
        : `${clean} (#${target.prNumber})`;
  }
  return `Merge pull request #${target.prNumber}`;
};

function parentsMatch(
  parents: unknown,
  target: Target,
  method?: MergeMethod,
): boolean {
  if (!Array.isArray(parents)) return false;
  const isMerge =
    parents.length === 2 &&
    record(parents[0]).sha === target.baseSha &&
    record(parents[1]).sha === target.headSha;
  const isSquash =
    parents.length === 1 && record(parents[0]).sha === target.baseSha;
  if (method === "merge") return isMerge;
  if (method === "squash") return isSquash;
  return isMerge || isSquash;
}

export function mergeGithub(options: Github) {
  const repoOf = (target: Target) => `${options.api}/repos/${target.repo}`;
  const pullOf = (target: Target) =>
    `${repoOf(target)}/pulls/${target.prNumber}`;
  // Remembers which method this process sent for a wish so a later `verify`
  // poll in the same process still enforces the exact expected parent shape.
  const sentMethods = options.sentMethods ?? new Map<string, MergeMethod>();
  const rememberMethod = (requestId: string, method: MergeMethod) => {
    sentMethods.delete(requestId);
    sentMethods.set(requestId, method);
    if (sentMethods.size > 256) {
      const oldest = sentMethods.keys().next().value;
      if (oldest !== undefined) sentMethods.delete(oldest);
    }
  };
  return {
    async inspect(target: Target, signal?: AbortSignal): Promise<Inspection> {
      const request = githubRequest(options, target.repo);
      const repo = repoOf(target);
      const access = await request(
        `${repo}/collaborators/${encodeURIComponent(target.forgeLogin)}/permission`,
        "GET",
        undefined,
        signal,
      );
      if (access.status !== 200) return waiting("permission-unread");
      const permission = record(access.body).permission;
      if (
        permission === "read" ||
        permission === "triage" ||
        permission === "none"
      )
        return { kind: "access-ended" };
      if (!["write", "maintain", "admin"].includes(String(permission)))
        return waiting("permission-unread");
      const ruleset =
        options.identity === "app"
          ? await appGuards(options, request, target, signal)
          : await publisherRules(request, repo, target.baseRef, signal);
      if (!ruleset) return waiting("rules-unread");
      const [owner = "", name = ""] = target.repo.split("/");
      const graphql = options.api.endsWith("/api/v3")
        ? options.api.replace(/\/v3$/, "/graphql")
        : `${options.api}/graphql`;
      const requestPage = (
        variables: Readonly<Record<string, unknown>>,
        query: string,
        maxBytes?: number,
      ) =>
        request(
          graphql,
          "POST",
          {
            query,
            variables: { owner, name, number: target.prNumber, ...variables },
          },
          signal,
          maxBytes,
        );
      const answer = await requestPage({}, MERGE_SEND_QUERY);
      if (answer.status !== 200) return waiting("github-unread");
      const clean = cleanPull(answer.body, target, options.identity);
      if (typeof clean === "string") return waiting(clean);
      const page = await readMergePull(answer, requestPage);
      const read = readyInspection(
        page.body,
        target,
        options.identity,
        ruleset,
      );
      if (read.kind !== "ready") return read;
      const held = await closingWait(
        githubRequest(
          { ...options, token: options.issueToken ?? options.token },
          target.repo,
        ),
        { api: options.api, graphql },
        target,
        read,
        policyText(page.body),
        signal,
      );
      return held ? waiting(held.code, held.reason) : read;
    },

    async send(
      target: Target,
      choice: MergeChoice = { method: "merge" },
      signal?: AbortSignal,
    ): Promise<Settlement | undefined> {
      rememberMethod(target.requestId, choice.method);
      const sent = await githubRequest(options, target.repo)(
        `${pullOf(target)}/merge`,
        "PUT",
        {
          sha: target.headSha,
          merge_method: choice.method,
          commit_title: commitTitle(target, choice),
          commit_message: trailer(target),
        },
        signal,
      );
      // These explicit merge rejections mean GitHub did not apply this send.
      return [403, 404, 405, 409, 422].includes(sent.status)
        ? { kind: "refused" }
        : undefined;
    },

    async observe(
      target: Target,
      method?: MergeMethod,
      signal?: AbortSignal,
    ): Promise<Settlement | undefined> {
      const expectedMethod = method ?? sentMethods.get(target.requestId);
      const request = githubRequest(options, target.repo);
      const read = await request(pullOf(target), "GET", undefined, signal);
      if (read.status !== 200) return undefined;
      const pull = record(read.body);
      if (pull.merged !== true) return undefined;
      const mergeCommitSha = pull.merge_commit_sha;
      const base = record(pull.base);
      if (
        String(record(base.repo).id) !== target.repositoryId ||
        record(pull.head).sha !== target.headSha ||
        base.ref !== target.baseRef ||
        !sha(mergeCommitSha)
      )
        return { kind: "contradicted" };
      const commit = await request(
        `${repoOf(target)}/commits/${mergeCommitSha}`,
        "GET",
        undefined,
        signal,
      );
      if (commit.status !== 200) return undefined;
      const body = record(commit.body);
      const message = record(body.commit).message;
      return typeof message === "string" &&
        message.trimEnd().split(/\r?\n/).slice(-2).join("\n") ===
          trailer(target) &&
        parentsMatch(body.parents, target, expectedMethod)
        ? { kind: "merged", mergeCommitSha }
        : { kind: "contradicted" };
    },
  };
}
