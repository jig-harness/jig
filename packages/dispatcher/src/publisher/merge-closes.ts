// Scope: whether a merge would make GitHub close an issue that may still owe
// an operator step. GitHub closes it with the merge, before any follow-up.
import { owedStep } from "../../../../plugin/shared/operator-steps.ts";
import {
  type Answer,
  fileOf,
  type Json,
  nodes,
  record,
} from "./merge-answers.ts";
import { closingRules } from "./operator-steps.ts";
import { closingRefs, type IssueRef } from "./pickup-close.ts";
import { labelsOf } from "./tracker.ts";

type Request = (
  url: string,
  method?: string,
  data?: object,
  cancellation?: AbortSignal,
) => Promise<Answer>;

/** Why the merge waits. */
interface ClosingWait {
  readonly code: "issue-unread" | "operator-steps";
  readonly reason: string;
}

interface Landing {
  readonly method: "merge" | "squash";
  readonly title?: string;
}

interface MergeTarget {
  readonly repo: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly baseRef: string;
  readonly headSha: string;
}

const CLOSES_QUERY = `query JigMergeCloses($owner: String!, $name: String!, $number: Int!, $commits: String) {
  repository(owner: $owner, name: $name) {
    databaseId
    pullRequest(number: $number) {
      headRefOid
      baseRefName
      baseRepository { url defaultBranchRef { name } }
      closingIssuesReferences(first: 64) { nodes { number repository { nameWithOwner } } pageInfo { hasNextPage } }
      commits(first: 100, after: $commits) { nodes { commit { message } } pageInfo { hasNextPage endCursor } }
    }
  }
}`;

const RULES_QUERY = `query JigIssueRules($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { target { ... on Commit {
      file(path: ".config/jig.yaml") { object { __typename ... on Blob { oid isTruncated text } } }
    } } }
  }
}`;

const keyOf = ({ repo, number }: IssueRef) => `${repo}#${number}`;

interface Closed {
  readonly linked: readonly IssueRef[];
  readonly named: readonly IssueRef[];
}

/** The pull request as GitHub shows it, or undefined unless it is the target
 * at the head that merges, into the base that it was read with. */
function pullOf({ status, body }: Answer, target: MergeTarget) {
  const envelope = record(body);
  const repository = record(record(envelope.data).repository);
  const pull = record(repository.pullRequest);
  const base = record(pull.baseRepository);
  const defaultBranch = record(base.defaultBranchRef).name;
  return status === 200 &&
    envelope.errors === undefined &&
    String(repository.databaseId) === target.repositoryId &&
    pull.headRefOid === target.headSha &&
    pull.baseRefName === target.baseRef &&
    typeof defaultBranch === "string" &&
    typeof base.url === "string" &&
    URL.canParse(base.url)
    ? { pull, defaultBranch, origin: new URL(base.url).origin }
    : undefined;
}

const linkedTo = (pull: Json): IssueRef[] | undefined =>
  nodes(pull.closingIssuesReferences)?.map((node) => {
    const { number, repository } = record(node);
    return {
      repo: String(record(repository).nameWithOwner).toLowerCase(),
      number: Number(number),
    };
  });

/** One page of commit messages and the cursor of the next one, or undefined
 * when GitHub does not show it whole. */
function messagesOf(pull: Json, after: string | undefined) {
  const commits = record(pull.commits);
  const { hasNextPage, endCursor } = record(commits.pageInfo);
  if (!Array.isArray(commits.nodes)) return undefined;
  const messages = commits.nodes.map(
    (node) => record(record(node).commit).message,
  );
  if (!messages.every((message) => typeof message === "string"))
    return undefined;
  if (hasNextPage === false) return { messages };
  return typeof endCursor === "string" && endCursor !== after
    ? { messages, next: endCursor }
    : undefined;
}

/** The issues linked to the pull request and those that the landing commit
 * messages name, or undefined when GitHub does not show them all. A merge
 * commit brings every commit's message, a squash only the title. */
async function closedBy(
  request: Request,
  graphql: string,
  target: MergeTarget,
  { method, title = "" }: Landing,
  signal: AbortSignal | undefined,
): Promise<Closed | undefined> {
  const [owner, name] = target.repo.split("/");
  const messages = method === "squash" ? [title] : [];
  let after: string | undefined;
  for (;;) {
    const variables = { owner, name, number: target.prNumber, commits: after };
    const shown = pullOf(
      await request(
        graphql,
        "POST",
        { query: CLOSES_QUERY, variables },
        signal,
      ),
      target,
    );
    if (!shown) return undefined;
    // Elsewhere GitHub closes nothing.
    if (shown.defaultBranch !== target.baseRef)
      return { linked: [], named: [] };
    const linked = linkedTo(shown.pull);
    const page =
      method === "merge" ? messagesOf(shown.pull, after) : { messages: [] };
    if (!linked || !page) return undefined;
    messages.push(...page.messages);
    after = page.next;
    if (after === undefined)
      return {
        linked,
        named: messages.flatMap((text) =>
          closingRefs(text, target.repo, shown.origin),
        ),
      };
  }
}

/** Whether `repo` never had an issue of this number. GitHub answers 404 also
 * for an issue that the token may not read, so only a number above the newest
 * one that it shows proves this. */
async function isUnused(
  request: Request,
  api: string,
  { repo, number }: IssueRef,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const { status, body } = await request(
    `${api}/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=1`,
    "GET",
    undefined,
    signal,
  );
  const newest = Array.isArray(body) ? record(body[0]).number : undefined;
  return status === 200 && typeof newest === "number" && number > newest;
}

type Rules = ReturnType<typeof closingRules>;

/** What another repository's default branch says about closing its issues. */
async function rulesOf(
  request: Request,
  graphql: string,
  repo: string,
  signal: AbortSignal | undefined,
): Promise<Rules> {
  const [owner, name] = repo.split("/");
  const { status, body } = await request(
    graphql,
    "POST",
    { query: RULES_QUERY, variables: { owner, name } },
    signal,
  );
  const envelope = record(body);
  const { defaultBranchRef } = record(record(envelope.data).repository);
  const file =
    status === 200 && envelope.errors === undefined
      ? fileOf(record(record(defaultBranchRef).target))
      : undefined;
  return file
    ? closingRules(file.text, false)
    : { unreadable: "GitHub did not show it to the publisher" };
}

/** Why an open issue may still owe a step under its repository's rules. */
function owedUnder(rules: Rules, shown: Json, place: string) {
  if ("unreadable" in rules)
    return `.config/jig.yaml of ${place} cannot be used: ${rules.unreadable}`;
  if (rules.ask)
    return "the repository's ops check decides that after the merge";
  return owedStep(
    {
      labels: labelsOf(shown),
      body: typeof shown.body === "string" ? shown.body : "",
      // GitHub shows an empty description as null.
      bodyIncomplete: typeof shown.body !== "string" && shown.body !== null,
    },
    rules.manualOpsLabel,
  )?.why;
}

/** The merge waits when an open issue that GitHub would close with it may
 * still owe an operator step, or when that cannot be read. `config` is the
 * base branch's `.config/jig.yaml`. An issue of another repository follows
 * that repository's own. */
export async function closingWait(
  request: Request,
  { api, graphql }: { readonly api: string; readonly graphql: string },
  target: MergeTarget,
  landing: Landing,
  config: string | undefined,
  signal?: AbortSignal,
): Promise<ClosingWait | undefined> {
  const closed = await closedBy(request, graphql, target, landing, signal);
  if (!closed)
    return {
      code: "issue-unread",
      reason:
        "Nothing was merged: GitHub did not show the publisher which issues the merge would close",
    };
  const linked = new Set(closed.linked.map(keyOf));
  const issues = new Map(
    [...closed.linked, ...closed.named].map((issue) => [keyOf(issue), issue]),
  );
  const rules = new Map([
    [target.repo.toLowerCase(), Promise.resolve(closingRules(config, false))],
  ]);
  function rulesFor(repo: string): Promise<Rules> {
    const read = rules.get(repo) ?? rulesOf(request, graphql, repo, signal);
    rules.set(repo, read);
    return read;
  }

  async function waitFor(issue: IssueRef): Promise<ClosingWait | undefined> {
    const key = keyOf(issue);
    const { status, body } = await request(
      `${api}/repos/${issue.repo}/issues/${issue.number}`,
      "GET",
      undefined,
      signal,
    );
    // A commit message can name an issue that was deleted or never there.
    if (
      !linked.has(key) &&
      (status === 410 ||
        (status === 404 && (await isUnused(request, api, issue, signal))))
    )
      return undefined;
    const shown = record(body);
    if (
      status !== 200 ||
      shown.number !== issue.number ||
      !Array.isArray(shown.labels)
    )
      return {
        code: "issue-unread",
        reason: `Nothing was merged: the publisher cannot read ${key}, which the merge would close`,
      };
    if (shown.pull_request || shown.state === "closed") return undefined;
    const why = owedUnder(
      await rulesFor(issue.repo),
      shown,
      issue.repo === target.repo.toLowerCase() ? "the base branch" : issue.repo,
    );
    return why === undefined
      ? undefined
      : {
          code: "operator-steps",
          reason: `Nothing was merged: the merge would close ${key}, which may still owe an operator step: ${why}`,
        };
  }

  const waits = await Promise.all([...issues.values()].map(waitFor));
  return waits.find((wait) => wait !== undefined);
}
