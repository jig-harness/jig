import { DEFAULT_HOLD_LABELS } from "@jig/protocol/hold-labels";
import {
  MERGE_SEND_QUERY,
  mergeReadFingerprint,
} from "@jig/protocol/merge-readiness";
import type {
  PublisherMergeReply,
  PublisherMergeRequest,
} from "@jig/protocol/contract";

export type Target = Extract<
  PublisherMergeReply["payload"],
  { step: "prepare" }
>["target"];
type Settlement = Extract<
  PublisherMergeRequest["payload"],
  { step: "settle" }
>["outcome"];
type Json = Record<string, unknown>;
interface Answer {
  readonly status: number;
  readonly body: unknown;
}
interface Github {
  readonly api: string;
  /** The token of a repository's owner. Each request about a target sends the
   * one for the target's own repository. */
  readonly token: (repo: string) => string;
  readonly identity: "app" | "publisher";
  readonly fetch?: typeof fetch;
}
type Inspection =
  | { readonly kind: "ready"; readonly evidence: string }
  | { readonly kind: "access-ended" | "waiting" };

const record = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
const sha = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const branchPath = (name: string) =>
  name.split("/").map(encodeURIComponent).join("/");
const BYTES = 1024 * 1024;
const RULES_PAGE = 100;

async function responseBody(response: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > BYTES) {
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
        body: response.ok ? await responseBody(response) : undefined,
      };
    } catch {
      return { status: 0, body: undefined };
    }
  };
}

function nodes(value: unknown): readonly unknown[] | undefined {
  const connection = record(value);
  return record(connection.pageInfo).hasNextPage === false &&
    Array.isArray(connection.nodes)
    ? connection.nodes
    : undefined;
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
  if (envelope.errors !== undefined) return undefined;
  const repo = record(record(envelope.data).repository);
  if (
    String(repo.databaseId) !== target.repositoryId ||
    String(repo.nameWithOwner).toLowerCase() !== target.repo
  )
    return undefined;
  const pull = record(repo.pullRequest);
  const base = record(pull.baseRef);
  if (
    pull.number !== target.prNumber ||
    pull.state !== "OPEN" ||
    pull.isDraft !== false ||
    pull.mergeable !== "MERGEABLE" ||
    !mergeStateAllowed(pull.mergeStateStatus, identity) ||
    pull.headRefOid !== target.headSha ||
    pull.baseRefName !== target.baseRef ||
    record(base.target).oid !== target.baseSha
  )
    return undefined;
  return pull;
}

function readyEvidence(
  value: unknown,
  target: Target,
  identity: Github["identity"],
): string | undefined {
  const pull = cleanPull(value, target, identity);
  if (!pull) return undefined;
  const head = record(record(pull.headRef).target);
  const threads = nodes(pull.reviewThreads);
  const labels = nodes(pull.labels);
  const checks =
    head.statusCheckRollup === null
      ? []
      : nodes(record(head.statusCheckRollup).contexts);
  if (
    head.oid !== target.headSha ||
    !threads ||
    !labels ||
    !checks ||
    threads.length !== record(pull.reviewThreads).totalCount ||
    threads.some((item) => record(item).isResolved !== true) ||
    labels.some((label) =>
      DEFAULT_HOLD_LABELS.includes(String(record(label).name)),
    )
  )
    return undefined;
  return mergeReadFingerprint(pull);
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

/** Whether GitHub's own rules hold this App back on the branch. A missing
 * rule, or one that cannot be read, does not establish a guard. */
async function branchGuard(
  request: ReturnType<typeof githubRequest>,
  repo: string,
  branch: string,
  signal?: AbortSignal,
) {
  const rules = await request(
    `${repo}/rules/branches/${branchPath(branch)}?per_page=${RULES_PAGE}`,
    "GET",
    undefined,
    signal,
  );
  if (rules.status !== 200 || !Array.isArray(rules.body)) return false;
  if (rules.body.length)
    return await rulesetGuard(request, repo, branch, rules.body, signal);
  // Classic protection is readable only with access to Administration.
  const protection = await request(
    `${repo}/branches/${branchPath(branch)}/protection`,
    "GET",
    undefined,
    signal,
  );
  const policy = record(protection.body);
  const reviews = record(policy.required_pull_request_reviews);
  return (
    protection.status === 200 &&
    record(policy.enforce_admins).enabled === true &&
    bypassEmpty(reviews.bypass_pull_request_allowances)
  );
}

async function appGuards(
  options: Github,
  request: ReturnType<typeof githubRequest>,
  target: Target,
  signal?: AbortSignal,
) {
  const installation = await request(
    `${options.api}/installation/repositories?per_page=100`,
    "GET",
    undefined,
    signal,
  );
  if (installation.status !== 200) return false;
  const { repositories, total_count: total } = record(installation.body);
  return (
    Array.isArray(repositories) &&
    repositories.length === total &&
    repositories.some(
      (repo) => String(record(repo).id) === target.repositoryId,
    ) &&
    (await branchGuard(
      request,
      `${options.api}/repos/${target.repo}`,
      target.baseRef,
      signal,
    ))
  );
}

const trailer = (target: Target) =>
  `Merge-requested-by: ${target.forgeLogin}\nMerge-request-id: ${target.requestId}`;

export function mergeGithub(options: Github) {
  const repoOf = (target: Target) => `${options.api}/repos/${target.repo}`;
  const pullOf = (target: Target) =>
    `${repoOf(target)}/pulls/${target.prNumber}`;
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
      if (access.status !== 200) return { kind: "waiting" };
      const permission = record(access.body).permission;
      if (
        permission === "read" ||
        permission === "triage" ||
        permission === "none"
      )
        return { kind: "access-ended" };
      if (!["write", "maintain", "admin"].includes(String(permission)))
        return { kind: "waiting" };
      if (
        options.identity === "app" &&
        !(await appGuards(options, request, target, signal))
      )
        return { kind: "waiting" };
      const [owner, name] = target.repo.split("/");
      const graphql = options.api.endsWith("/api/v3")
        ? options.api.replace(/\/v3$/, "/graphql")
        : `${options.api}/graphql`;
      const answer = await request(
        graphql,
        "POST",
        {
          query: MERGE_SEND_QUERY,
          variables: { owner, name, number: target.prNumber },
        },
        signal,
      );
      const evidence =
        answer.status === 200
          ? readyEvidence(answer.body, target, options.identity)
          : undefined;
      return evidence ? { kind: "ready", evidence } : { kind: "waiting" };
    },

    async send(
      target: Target,
      signal?: AbortSignal,
    ): Promise<Settlement | undefined> {
      const sent = await githubRequest(options, target.repo)(
        `${pullOf(target)}/merge`,
        "PUT",
        {
          sha: target.headSha,
          merge_method: "merge",
          commit_title: `Merge pull request #${target.prNumber}`,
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
      signal?: AbortSignal,
    ): Promise<Settlement | undefined> {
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
      );
      if (commit.status !== 200) return undefined;
      const body = record(commit.body);
      const message = record(body.commit).message;
      const parents = body.parents;
      return typeof message === "string" &&
        message.trimEnd().split(/\r?\n/).slice(-2).join("\n") ===
          trailer(target) &&
        Array.isArray(parents) &&
        parents.length === 2 &&
        record(parents[0]).sha === target.baseSha &&
        record(parents[1]).sha === target.headSha
        ? { kind: "merged", mergeCommitSha }
        : { kind: "contradicted" };
    },
  };
}
