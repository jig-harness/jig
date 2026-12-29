// Scope: what GitHub shows of a push or a pull request that the owner says was
// made. The Hub reads it here, and never takes the owner's word for it.
import type { EffectTarget } from "@jig/protocol/contract";
import { fieldsOf } from "../adapters/source-bindings/answer-fields.ts";
import type { GitHubApi } from "../adapters/source-bindings/github-calls.ts";
import type { AppliedProof } from "../storage/effect-outcomes.ts";
import { opensPullRequest } from "../storage/effects.ts";

export type ForgeReader = Pick<GitHubApi, "rest"> &
  Partial<Pick<GitHubApi, "graphql">>;

const READ_MS = 15_000;

export interface Reading {
  /** What GitHub answered, for the owner to see. */
  readonly observed: Readonly<Record<string, unknown>>;
  /** What that proves, if the answer names all of it. */
  readonly proof?: AppliedProof;
}

const str = (value: unknown) => (typeof value === "string" ? value : undefined);

function branchReading(
  { repo, branch }: Extract<EffectTarget, { branch: string }>,
  answer: unknown,
  observedAtMs: number,
): Reading {
  const commit = str(fieldsOf(fieldsOf(answer)?.object)?.sha);
  return {
    observed: { repo, branch, commit },
    ...(commit === undefined
      ? {}
      : {
          proof: {
            kind: "git-push-applied",
            observedCommitSha: commit,
            observedAtMs,
          },
        }),
  };
}

function pullReading(
  repo: string,
  number: string,
  answer: unknown,
  observedAtMs: number,
): Reading {
  const pull = fieldsOf(answer);
  const head = fieldsOf(pull?.head);
  const headRepo = str(fieldsOf(head?.repo)?.full_name);
  const headBranch = str(head?.ref);
  const headCommitSha = str(head?.sha);
  const baseBranch = str(fieldsOf(pull?.base)?.ref);
  return {
    observed: {
      repo,
      pullRequest: Number(number),
      state: pull?.state,
      title: pull?.title,
      headRepo,
      headBranch,
      headCommit: headCommitSha,
      baseBranch,
    },
    ...(headRepo && headBranch && headCommitSha && baseBranch
      ? {
          proof: {
            kind: "forge-write-applied",
            forgeRecordId: number,
            pullRequest: {
              repo: headRepo,
              baseBranch,
              headBranch,
              headCommitSha,
            },
            observedAtMs,
          },
        }
      : {}),
  };
}

/** Read the branch that a push moved, or the pull request of this number. Any
 * other effect, and an answer that GitHub did not give, has no reading. */
export async function readMade(
  forge: ForgeReader,
  target: EffectTarget,
  named: string,
  nowMs: number,
): Promise<Reading | undefined> {
  const read = async (repo: string, path: string) => {
    const answer = await forge.rest({
      path: `repos/${repo}/${path}`,
      signal: AbortSignal.timeout(READ_MS),
      deadlineAt: nowMs + READ_MS,
    });
    return answer.ok ? (JSON.parse(answer.value.body) as unknown) : undefined;
  };
  if ("expectedNewHeadSha" in target) {
    const branch = target.branch.split("/").map(encodeURIComponent).join("/");
    const answer = await read(target.repo, `git/ref/heads/${branch}`);
    return answer === undefined
      ? undefined
      : branchReading(target, answer, nowMs);
  }
  if (opensPullRequest(target) && /^[1-9]\d{0,14}$/.test(named)) {
    const answer = await read(target.repo, `pulls/${named}`);
    return answer === undefined
      ? undefined
      : pullReading(target.repo, named, answer, nowMs);
  }
  return undefined;
}
