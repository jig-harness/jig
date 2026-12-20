import {
  mergeReadFingerprint,
  PULL_READINESS_QUERY,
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
  readonly token: () => string;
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

function githubRequest(options: Github) {
  return async (
    url: string,
    method = "GET",
    data?: object,
  ): Promise<Answer> => {
    try {
      const response = await (options.fetch ?? fetch)(url, {
        method,
        redirect: "error",
        keepalive: false,
        signal: AbortSignal.timeout(10_000),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${options.token()}`,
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

function cleanPull(body: unknown, target: Target) {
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
    pull.mergeStateStatus !== "CLEAN" ||
    pull.headRefOid !== target.headSha ||
    pull.baseRefName !== target.baseRef ||
    record(base.target).oid !== target.baseSha
  )
    return undefined;
  return { pull, policy: repo.policy };
}

function readyEvidence(value: unknown, target: Target): string | undefined {
  const response = cleanPull(value, target);
  if (!response) return undefined;
  const { pull, policy } = response;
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
      ["jig:hold", "ci:hold"].includes(String(record(label).name)),
    )
  )
    return undefined;
  return mergeReadFingerprint(pull, policy);
}

function bypassEmpty(value: unknown) {
  const bypass = record(value);
  return ["apps", "teams", "users"].every(
    (key) => Array.isArray(bypass[key]) && bypass[key].length === 0,
  );
}

async function branchGuard(
  request: ReturnType<typeof githubRequest>,
  repo: string,
  branch: string,
) {
  // A missing rule or an unreadable bypass list does not establish a guard.
  const protection = await request(
    `${repo}/branches/${branchPath(branch)}/protection`,
  );
  if (protection.status !== 200) return false;
  const policy = record(protection.body);
  const reviews = record(policy.required_pull_request_reviews);
  const rulesets = await request(
    `${repo}/rulesets?includes_parents=true&per_page=100`,
  );
  return (
    record(policy.enforce_admins).enabled === true &&
    bypassEmpty(reviews.bypass_pull_request_allowances) &&
    rulesets.status === 200 &&
    Array.isArray(rulesets.body) &&
    rulesets.body.length === 0
  );
}

async function appGuards(
  options: Github,
  request: ReturnType<typeof githubRequest>,
  target: Target,
) {
  const installation = await request(
    `${options.api}/installation/repositories?per_page=100`,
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
    ))
  );
}

const trailer = (target: Target) =>
  `Merge-requested-by: ${target.forgeLogin}\nMerge-request-id: ${target.requestId}`;

export function mergeGithub(options: Github) {
  const request = githubRequest(options);
  const repoOf = (target: Target) => `${options.api}/repos/${target.repo}`;
  const pullOf = (target: Target) =>
    `${repoOf(target)}/pulls/${target.prNumber}`;
  return {
    async inspect(target: Target): Promise<Inspection> {
      const repo = repoOf(target);
      const access = await request(
        `${repo}/collaborators/${encodeURIComponent(target.forgeLogin)}/permission`,
      );
      if (access.status !== 200) return { kind: "waiting" };
      if (
        !["write", "maintain", "admin"].includes(
          String(record(access.body).permission),
        )
      )
        return { kind: "access-ended" };
      if (
        options.identity === "app" &&
        !(await appGuards(options, request, target))
      )
        return { kind: "waiting" };
      const [owner, name] = target.repo.split("/");
      const graphql = options.api.endsWith("/api/v3")
        ? options.api.replace(/\/v3$/, "/graphql")
        : `${options.api}/graphql`;
      const answer = await request(graphql, "POST", {
        query: PULL_READINESS_QUERY,
        variables: { owner, name, number: target.prNumber },
      });
      const evidence =
        answer.status === 200 ? readyEvidence(answer.body, target) : undefined;
      return evidence ? { kind: "ready", evidence } : { kind: "waiting" };
    },

    async send(target: Target): Promise<Settlement | undefined> {
      const sent = await request(`${pullOf(target)}/merge`, "PUT", {
        sha: target.headSha,
        merge_method: "merge",
        commit_title: `Merge pull request #${target.prNumber}`,
        commit_message: trailer(target),
      });
      // These explicit merge rejections mean GitHub did not apply this send.
      return [405, 409].includes(sent.status) ? { kind: "refused" } : undefined;
    },

    async observe(target: Target): Promise<Settlement | undefined> {
      const read = await request(pullOf(target));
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
        message.trimEnd().endsWith(trailer(target)) &&
        Array.isArray(parents) &&
        parents.length === 2 &&
        record(parents[0]).sha === target.baseSha &&
        record(parents[1]).sha === target.headSha
        ? { kind: "merged", mergeCommitSha }
        : { kind: "contradicted" };
    },
  };
}
