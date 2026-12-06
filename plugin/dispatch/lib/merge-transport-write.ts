/** The pinned GitHub write and its independent post-merge observation. */
import { valueAt } from "../../shared/guards.ts";
import {
  failureOf,
  outboundFailure,
  type OutboundFailure,
} from "../../shared/outbound/failure.ts";
import type {
  githubFetchTransport,
  GitHubCall,
} from "../../shared/outbound/github-fetch.ts";
import { ok } from "../../shared/outcome.ts";
import type { CertifiedMergeRequest } from "./merge-transport.ts";

const MERGE_PULL = `mutation JigMergePull($input: MergePullRequestInput!) {
  mergePullRequest(input: $input) {
    pullRequest { baseRefName mergeCommit { oid } }
  }
}`;

const CHECK_MERGE = `query JigCheckMerge($owner: String!, $repo: String!, $pr: Int!) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $pr) { id state headRefOid baseRefName mergeCommit { oid } }
  }
}`;

type AppTransport = ReturnType<typeof githubFetchTransport>;
type WriteResult =
  | { ok: true; value: { mergeCommit: string } }
  | { ok: false; failure: OutboundFailure; stage: "merge" | "verify" };

function described(value: unknown): string {
  return typeof value === "string"
    ? JSON.stringify(value.slice(0, 255))
    : "missing";
}

function commitOf(pull: unknown): string | null {
  const oid = valueAt(pull, "mergeCommit", "oid");
  return typeof oid === "string" && /^[0-9a-f]{40}$/i.test(oid) ? oid : null;
}

export async function writeMerge(
  transport: AppTransport,
  target: CertifiedMergeRequest,
  slug: string,
  writeCall: GitHubCall,
  observeCall: () => GitHubCall,
  beforeSend: () => OutboundFailure | null,
): Promise<WriteResult> {
  const { base, head, nodeId, pr } = target;
  function mismatch(reason: string, cause?: OutboundFailure): WriteResult {
    return {
      ok: false,
      stage: "verify",
      failure: outboundFailure(
        cause?.code ?? "invalid",
        `PR #${pr} admitted into ${JSON.stringify(base.name)} at head ${head}. ${reason}`,
        { sent: true, cause },
      ),
    };
  }
  let writeStarted = false;
  const written = await sendMutation();
  async function sendMutation() {
    try {
      return await transport.graphql({
        ...writeCall,
        operation: "dispatch.merge-app.merge",
        query: MERGE_PULL,
        variables: {
          input: {
            pullRequestId: nodeId,
            expectedHeadOid: head,
            mergeMethod: target.method.toUpperCase(),
          },
        },
        beforeSend: () => {
          const failure = beforeSend();
          writeStarted = failure === null;
          return failure;
        },
      });
    } catch (error) {
      if (!writeStarted) throw error;
      return { ok: false as const, failure: failureOf(error) };
    }
  }
  if (!written.ok)
    return writeStarted
      ? mismatch(
          `The merge mutation returned no usable answer (${written.failure.code}).`,
          written.failure,
        )
      : { ...written, stage: "merge" };
  const mutation = valueAt(written.value, "mergePullRequest", "pullRequest");
  const mutationBase = valueAt(mutation, "baseRefName");
  const commit = commitOf(mutation);
  if (mutationBase !== base.name || commit === null)
    return mismatch(
      `The merge mutation reported destination ${described(mutationBase)} and merge commit ${described(commit)}.`,
    );

  const [owner, repo] = slug.split("/");
  const observed = await transport
    .graphql({
      ...observeCall(),
      operation: "dispatch.merge-app.verify-merge",
      query: CHECK_MERGE,
      variables: { owner, repo, pr },
      once: true,
    })
    .catch((error: unknown) => ({
      ok: false as const,
      failure: failureOf(error),
    }));
  if (!observed.ok)
    return mismatch(
      `The merge mutation returned commit ${commit}. The pull request re-read returned no usable answer (${observed.failure.code}).`,
      observed.failure,
    );
  const pull = valueAt(observed.value, "repository", "pullRequest");
  const observedId = valueAt(pull, "id");
  const observedState = valueAt(pull, "state");
  const observedBase = valueAt(pull, "baseRefName");
  const observedHead = valueAt(pull, "headRefOid");
  const observedCommit = commitOf(pull);
  if (
    observedId !== nodeId ||
    observedState !== "MERGED" ||
    observedBase !== base.name ||
    observedHead !== head ||
    observedCommit !== commit
  )
    return mismatch(
      `The merge mutation returned commit ${commit}. The re-read reported pull request ID ${described(observedId)}, state ${described(observedState)}, destination ${described(observedBase)}, head ${described(observedHead)}, and merge commit ${described(observedCommit)}.`,
    );
  return ok({ mergeCommit: commit });
}
