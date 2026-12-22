// Scope: whether a merge would make GitHub close an issue that may still owe
// an operator step. GitHub closes it with the merge, before any follow-up.
import { owedStep } from "../../../../plugin/shared/operator-steps.ts";
import { type Answer, nodes, record } from "./merge-answers.ts";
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
      baseRepository { url defaultBranchRef { name } }
      closingIssuesReferences(first: 64) { nodes { number repository { nameWithOwner } } pageInfo { hasNextPage } }
      commits(first: 100, after: $commits) { nodes { commit { message } } pageInfo { hasNextPage endCursor } }
    }
  }
}`;

const keyOf = ({ repo, number }: IssueRef) => `${repo}#${number}`;

/** The issues linked to the pull request and those that the landing commit
 * messages name, or undefined when GitHub does not show them all. A merge
 * commit brings every commit's message, a squash only the title. */
async function closedBy(
  request: Request,
  graphql: string,
  target: MergeTarget,
  { method, title = "" }: Landing,
  signal: AbortSignal | undefined,
): Promise<
  | {
      readonly linked: readonly IssueRef[];
      readonly named: readonly IssueRef[];
    }
  | undefined
> {
  const [owner, name] = target.repo.split("/");
  const messages = method === "squash" ? [title] : [];
  let after: string | undefined;
  for (;;) {
    const { status, body } = await request(
      graphql,
      "POST",
      {
        query: CLOSES_QUERY,
        variables: { owner, name, number: target.prNumber, commits: after },
      },
      signal,
    );
    const envelope = record(body);
    const repository = record(record(envelope.data).repository);
    const pull = record(repository.pullRequest);
    const base = record(pull.baseRepository);
    const defaultBranch = record(base.defaultBranchRef).name;
    if (
      status !== 200 ||
      envelope.errors !== undefined ||
      String(repository.databaseId) !== target.repositoryId ||
      pull.headRefOid !== target.headSha ||
      typeof defaultBranch !== "string" ||
      typeof base.url !== "string" ||
      !URL.canParse(base.url)
    )
      return undefined;
    // Elsewhere GitHub closes nothing.
    if (defaultBranch !== target.baseRef) return { linked: [], named: [] };

    const linked = nodes(pull.closingIssuesReferences)?.map((node) => {
      const { number, repository: place } = record(node);
      return {
        repo: String(record(place).nameWithOwner).toLowerCase(),
        number: Number(number),
      };
    });
    if (!linked) return undefined;
    if (method === "merge") {
      const commits = record(pull.commits);
      const page = record(commits.pageInfo);
      if (!Array.isArray(commits.nodes)) return undefined;
      for (const node of commits.nodes) {
        const { message } = record(record(node).commit);
        if (typeof message !== "string") return undefined;
        messages.push(message);
      }
      if (page.hasNextPage !== false) {
        if (typeof page.endCursor !== "string" || page.endCursor === after)
          return undefined;
        after = page.endCursor;
        continue;
      }
    }
    const { origin } = new URL(base.url);
    return {
      linked,
      named: messages.flatMap((text) => closingRefs(text, target.repo, origin)),
    };
  }
}

/** The merge waits when an open issue that GitHub would close with it may
 * still owe an operator step, or when that cannot be read. `config` is the
 * base branch's `.config/jig.yaml`. */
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
  const rules = closingRules(config, false);

  async function waitFor(issue: IssueRef): Promise<ClosingWait | undefined> {
    const key = keyOf(issue);
    const { status, body } = await request(
      `${api}/repos/${issue.repo}/issues/${issue.number}`,
      "GET",
      undefined,
      signal,
    );
    // A commit message can name an issue that is not there.
    if ((status === 404 || status === 410) && !linked.has(key))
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
    const why =
      "unreadable" in rules
        ? `.config/jig.yaml of the base branch cannot be used: ${rules.unreadable}`
        : rules.ask
          ? "the repository's ops check decides that after the merge"
          : owedStep(
              {
                labels: labelsOf(shown),
                body: typeof shown.body === "string" ? shown.body : "",
                // GitHub shows an empty description as null.
                bodyIncomplete:
                  typeof shown.body !== "string" && shown.body !== null,
              },
              rules.manualOpsLabel,
            )?.why;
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
