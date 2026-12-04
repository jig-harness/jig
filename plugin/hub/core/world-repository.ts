/**
 * The repository facts the hub's copy keeps beside a repository's open
 * pull requests: what the dispatcher's observe phase reads of the
 * repository itself (its name and default branch, the configuration file
 * on that branch), its open GitHub issues for a queue kept on GitHub
 * Issues, and its recent merges, whose comments carry the follow-up
 * markers. Each read here is a conditional REST read through the governed
 * outbound port; an answer GitHub gives as `304 Not Modified` costs no
 * request of the primary rate limit.
 *
 * | Read | Requests | GraphQL points |
 * | --- | --- | --- |
 * | The repository (`GET /repos/{r}`) | 1 | 0 |
 * | Its configuration file on the default branch | 1 | 0 |
 * | Its open issues, 100 a page | 1 a page, at most 3 | 0 |
 * | Its recently updated closed pull requests, one page of 100 | 1 | 0 |
 * | One GitHub issue (`GET /repos/{r}/issues/{n}`) | 1 | 0 |
 */
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import type { OutboundAnswer, OutboundOutcome } from "./outbound.ts";
import type { UnitContext } from "./unit.ts";
import { githubIssueWrite, pullWrite, record } from "./world-facts.ts";
import {
  githubIssueTarget,
  type FactWrite,
  type TargetWrite,
} from "./world-operations.ts";

/** The configuration file the dispatcher reads on the default branch. */
export const CONFIGURATION_PATH = ".config/jig.yaml";

/** How many pages of open issues a repository read lists before it stops holding them. */
const ISSUE_PAGES = 3;

/** The REST reads a repository read goes through, from the world reader. */
export interface RepositoryReads {
  rest(
    context: UnitContext,
    repository: string,
    path: string,
  ): Promise<OutboundOutcome<OutboundAnswer>>;
  pages(
    context: UnitContext,
    repository: string,
    first: string,
    wrapper?: string,
    most?: number,
  ): Promise<OutboundOutcome<{ items: unknown[]; notModified: boolean }>>;
}

const invalid = (reason: string) => ({
  ok: false as const,
  failure: outboundFailure("invalid", reason),
});

/** The text a contents answer holds, decoded from base64; null when it holds none. */
function decodedContent(body: unknown): string | null {
  const file = record(body);
  if (file?.encoding !== "base64" || typeof file.content !== "string")
    return null;
  const binary = atob(file.content.replaceAll("\n", ""));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * The repository's own facts: `slug`, `defaultBranch` and `config`, the
 * configuration file on the default branch (null where the branch holds
 * none).
 */
async function ownFacts(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  version: number,
): Promise<OutboundOutcome<{ facts: FactWrite[]; notModified: boolean }>> {
  const api = `/repos/${repository}`;
  const answer = await reads.rest(context, repository, api);
  if (!answer.ok) return answer;
  const body = record(answer.value.body);
  const branch = body?.default_branch;
  const slug = body?.full_name;
  if (typeof branch !== "string" || typeof slug !== "string")
    return invalid("the hub's repository answer lacks its default branch");
  const file = await reads.rest(
    context,
    repository,
    `${api}/contents/${CONFIGURATION_PATH}?ref=${encodeURIComponent(branch)}`,
  );
  if (!file.ok && file.failure.code !== "not-found") return file;
  const config = file.ok ? decodedContent(file.value.body) : null;
  if (file.ok && config === null)
    return invalid("the hub's configuration answer is not a base64 file");
  return ok({
    facts: [
      { fact: "slug", value: slug, version },
      { fact: "defaultBranch", value: branch, version },
      { fact: "config", value: config, version },
    ],
    notModified:
      answer.value.notModified && (!file.ok || file.value.notModified),
  });
}

/**
 * The repository's open issues, pull requests left out: an `issue:<n>`
 * write for each and the `openIssues` fact listing them. A repository with
 * more than `ISSUE_PAGES` pages of open issues holds `openIssues` as null,
 * which tells a reader the hub does not hold its queue.
 */
async function openIssues(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  version: number,
): Promise<
  OutboundOutcome<{
    fact: FactWrite;
    writes: TargetWrite[];
    notModified: boolean;
  }>
> {
  const listed = await reads.pages(
    context,
    repository,
    `/repos/${repository}/issues?state=open&per_page=100`,
    undefined,
    ISSUE_PAGES,
  );
  if (!listed.ok && listed.failure.code === "too-costly")
    return ok({
      fact: { fact: "openIssues", value: null, version },
      writes: [],
      notModified: false,
    });
  if (!listed.ok) return listed;
  const writes: TargetWrite[] = [];
  const numbers: number[] = [];
  for (const item of listed.value.items) {
    const issue = record(item);
    if (issue === null || record(issue.pull_request) !== null) continue;
    const number = issue.number;
    if (typeof number !== "number" || !Number.isSafeInteger(number))
      return invalid(
        "the hub's issue page contains an issue without its number",
      );
    const write = githubIssueWrite(githubIssueTarget(number), issue);
    if (write === null)
      return invalid(
        "the hub's issue page contains an issue without its version",
      );
    writes.push(write);
    numbers.push(number);
  }
  return ok({
    fact: {
      fact: "openIssues",
      value: numbers.sort((a, b) => a - b),
      version,
    },
    writes,
    notModified: listed.value.notModified,
  });
}

/**
 * The pull requests merged among the 100 closed ones updated last: a write
 * for each, marked to be read when first discovered so its comments (and
 * the follow-up markers in them) are held, and the `recentMerges` fact.
 */
async function recentMerges(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  version: number,
): Promise<
  OutboundOutcome<{
    fact: FactWrite;
    writes: TargetWrite[];
    notModified: boolean;
  }>
> {
  const answer = await reads.rest(
    context,
    repository,
    `/repos/${repository}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
  );
  if (!answer.ok) return answer;
  if (!Array.isArray(answer.value.body))
    return invalid("the hub's closed pull request page lacks its list");
  const writes: TargetWrite[] = [];
  const numbers: number[] = [];
  for (const item of answer.value.body) {
    const pull = record(item);
    const number = pull?.number;
    if (typeof pull?.merged_at !== "string") continue;
    if (
      typeof number !== "number" ||
      !Number.isSafeInteger(number) ||
      number < 1
    )
      return invalid("the hub's closed pull request page lacks a number");
    const write = pullWrite(`pull:${number}`, pull);
    if (write === null)
      return invalid("the hub's closed pull request page lacks a version");
    writes.push({ ...write, markOnHeadChange: "discovered" });
    numbers.push(number);
  }
  return ok({
    fact: {
      fact: "recentMerges",
      value: numbers.sort((a, b) => a - b),
      version,
    },
    writes,
    notModified: answer.value.notModified,
  });
}

/** What a repository read adds beside its open pull requests: the repository's facts and the writes of its issues and merges. */
export async function repositoryExtras(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  version: number,
): Promise<
  OutboundOutcome<{
    facts: FactWrite[];
    writes: TargetWrite[];
    notModified: boolean;
  }>
> {
  const own = await ownFacts(reads, context, repository, version);
  if (!own.ok) return own;
  const issues = await openIssues(reads, context, repository, version);
  if (!issues.ok) return issues;
  const merges = await recentMerges(reads, context, repository, version);
  if (!merges.ok) return merges;
  return ok({
    facts: [...own.value.facts, issues.value.fact, merges.value.fact],
    writes: [...issues.value.writes, ...merges.value.writes],
    notModified:
      own.value.notModified &&
      issues.value.notModified &&
      merges.value.notModified,
  });
}

/** One GitHub issue read on its own: its facts, or closed when it is gone. */
export async function readGitHubIssue(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  target: string,
  version: number,
): Promise<OutboundOutcome<{ writes: TargetWrite[]; notModified: boolean }>> {
  const number = Number(/^issue:(\d+)$/.exec(target)?.[1]);
  if (!Number.isSafeInteger(number) || number < 1)
    return invalid("the hub's issue target is invalid");
  const answer = await reads.rest(
    context,
    repository,
    `/repos/${repository}/issues/${number}`,
  );
  if (!answer.ok && answer.failure.code === "not-found")
    return ok({
      writes: [
        { target, kind: "issue", facts: [], open: { value: false, version } },
      ],
      notModified: false,
    });
  if (!answer.ok) return answer;
  const write = githubIssueWrite(target, answer.value.body);
  return write === null
    ? invalid("the hub's issue answer is a pull request or lacks its version")
    : ok({ writes: [write], notModified: answer.value.notModified });
}
