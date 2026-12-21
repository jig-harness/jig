// Scope: observe and send one prepared push under the publisher's effect ledger.
import { previewOf, requireUnguarded } from "./dashboard-preview.ts";
import type { AppliedProof } from "./effects.ts";
import type { githubForge } from "./forge.ts";
import { type gitRepository, workflowPaths } from "./git.ts";
import { requireRoundComparison, requireRoundPush } from "./prepare-round.ts";
import { isDriven } from "@jig/protocol/earlier-line";
import { publicationRefusals } from "@jig/protocol/publication-preview";
import { PublicationProblem, Unanswered } from "./problem.ts";
import { MOVED as BRANCH_MOVED } from "./git.ts";
import type { PublicationClaim } from "./proposal.ts";
import type { Prepared } from "./publications.ts";
import { pushEffect } from "./recovery.ts";
import type { PublisherSettings } from "./settings.ts";
import { carryOut, person, type Work } from "./work.ts";
import { workflowPushRefusal, workflowPushRight } from "./workflow-right.ts";

type Git = ReturnType<typeof gitRepository>;
type Forge = ReturnType<typeof githubForge>;
type Alone = <T>(run: () => Promise<T>) => Promise<T>;

export async function observePush(
  git: Git,
  { branch, baseSha, commit }: Prepared,
  now: () => number,
): Promise<AppliedProof | undefined> {
  const head = await git.head(branch);
  const isThere =
    head === commit ||
    (head !== undefined &&
      head !== baseSha &&
      (await git.contains(branch, head, commit)));
  return isThere
    ? {
        kind: "git-push-applied",
        observedCommitSha: commit,
        observedAtMs: now(),
      }
    : undefined;
}

/** Older prepared rounds can lack a recorded comparison. */
export async function checkRoundBase(
  claim: PublicationClaim,
  { branch, baseBranch, round }: Prepared,
  forge: Forge,
) {
  if (round && (round.merges || claim.baseBranch !== undefined))
    await forge.requireBase(round.prNumber, branch, baseBranch);
}

/** The earlier dispatcher line can start a drive after the Hub's last read. The
 * push then waits until that is over, or until the Hub ends the round. The
 * author's branch can also become the default one, which no round pushes to. */
async function requireTakenOver(
  forge: Forge,
  { prNumber, branch }: { prNumber: number; branch: string },
  nowMs: number,
) {
  if ((await forge.defaultBranch()) === branch)
    throw new PublicationProblem(
      "failed",
      `${branch} is the default branch now, so no round pushes to it`,
    );
  if (isDriven(await forge.earlierLine(prNumber), nowMs))
    throw new Unanswered(`The earlier dispatcher works on #${prNumber} now`);
}

async function checkApprovedBase(
  claim: PublicationClaim,
  prepared: Prepared,
  { git, forge, alone }: { git: Git; forge: Forge; alone: Alone },
) {
  const currentDefault = await forge.defaultBranch();
  if (
    prepared.branch === currentDefault ||
    (claim.baseBranch === undefined && currentDefault !== prepared.baseBranch)
  )
    throw person("The default branch changed after the proposal was prepared");
  const config = await alone(async () => {
    await git.prepare(prepared.baseBranch, prepared.baseSha);
    return await git.publicationPolicy();
  });
  if (
    previewOf(prepared, config, prepared.preview?.diff)?.digest !==
    prepared.preview?.digest
  )
    throw person("The protected files changed after the proposal was prepared");
}

/** Unasked replies also check policy at handover. */
export function unaskedRecheck(
  prepared: Prepared,
  headSha: string,
  services: { git: Git; forge: Forge },
  alone: Alone,
) {
  return async () => {
    await alone(() => requireUnguarded(services.git, prepared));
    await requireRoundComparison(prepared, headSha, services);
  };
}

/** Check that an approved branch still points to the prepared commit on the expected base. */
export async function requireApprovedHead(
  claim: PublicationClaim,
  prepared: Prepared,
  { git, forge }: { git: Git; forge: Forge },
) {
  const defaultBranch = await forge.defaultBranch();
  if (
    prepared.branch === defaultBranch ||
    prepared.baseBranch !== (claim.baseBranch ?? defaultBranch) ||
    !(await git.head(prepared.baseBranch))
  )
    throw person(publicationRefusals["base-changed"]);
  const head = await git.head(prepared.branch);
  if (!head) throw person(publicationRefusals["branch-absent"]);
  if (head !== prepared.commit)
    throw person(publicationRefusals["branch-moved"]);
}

/** Why pushing `prepared` would be refused by GitHub for missing the `workflows`
 * right, or undefined when no workflow file changes or the right is present. */
export async function workflowPushProblem(
  claim: Pick<PublicationClaim, "leaseId" | "baseSha">,
  prepared: Prepared,
  settings: PublisherSettings | undefined,
  git: Git,
): Promise<string | undefined> {
  if (!settings || !prepared.patchDigest) return undefined;
  // GitHub takes a workflow file without the right when another branch holds
  // the same one, so a merge needs it only for a version of its own.
  const { merges } = prepared.round ?? {};
  const changed = merges
    ? await git.joinedFiles(prepared.baseSha, merges, prepared.commit)
    : prepared.files;
  const workflows = workflowPaths(changed);
  if (workflows.length === 0) return undefined;
  const right = workflowPushRight(settings, prepared.repo);
  if (right.state !== "missing") return undefined;
  return workflowPushRefusal(workflows, right.kind, claim, prepared.branch);
}

/** Refuse a workflow-file push before reserving or sending it. */
async function requireWorkflowPushRight(
  claim: Pick<PublicationClaim, "leaseId" | "baseSha">,
  prepared: Prepared,
  settings: PublisherSettings | undefined,
  git: Git,
): Promise<void> {
  const blocked = await workflowPushProblem(claim, prepared, settings, git);
  if (blocked !== undefined) throw person(blocked);
}

export async function pushPrepared(
  work: Work,
  prepared: Prepared,
  patchDigest: string,
  options: {
    git: Git;
    forge: Forge;
    alone: Alone;
    now: () => number;
    checkUnguarded: boolean;
    decision: string | undefined;
    settings?: PublisherSettings;
  },
) {
  const { claim } = work.request;
  const { branch, commit, baseSha, round } = prepared;
  const { git, forge, now, decision, settings } = options;
  await requireWorkflowPushRight(claim, prepared, settings, git);
  const comparisonBase =
    round?.comparisonBaseSha ??
    prepared.preview?.round?.baseSha ??
    claim.round?.comparisonBaseSha ??
    round?.merges;
  const check = async () => {
    await requireWorkflowPushRight(claim, prepared, settings, git);
    if (claim.round?.takenOver)
      await requireTakenOver(
        forge,
        { prNumber: claim.round.prNumber, branch },
        now(),
      );
    if (round && comparisonBase)
      await requireRoundPush(prepared, options, comparisonBase);
    else await checkRoundBase(claim, prepared, forge);
  };
  if (
    round?.merges &&
    (await git.parents(commit)).join() !== [baseSha, round.merges].join()
  )
    throw new PublicationProblem(
      "failed",
      "The commit does not merge the base branch into the pull request",
    );

  let sent = false;
  await carryOut(
    work,
    pushEffect(claim, prepared, patchDigest, decision),
    `Pushing ${branch}`,
    async () => {
      if ((round && sent) || (await observePush(git, prepared, now))) return;
      if (round) await check();
      else {
        await requireWorkflowPushRight(claim, prepared, settings, git);
        if (decision) await checkApprovedBase(claim, prepared, options);
      }
    },
    async () => {
      sent = true;
      const result = await git.push(branch, round ? baseSha : null, commit);
      // A repeated Git request after a lost reply still carries the old lease.
      const proof = await observePush(git, prepared, now);
      if (proof) return { applied: proof };
      if (result.kind === "refused")
        return {
          refused: {
            kind: "git-lease-rejected",
            refusedAtMs: now(),
            reason: result.reason || "The remote rejected the branch",
          },
        };
      throw new Unanswered("The pushed branch is not there");
    },
    round
      ? check
      : async () => {
          await requireWorkflowPushRight(claim, prepared, settings, git);
          if (options.checkUnguarded)
            await options.alone(() => requireUnguarded(git, prepared));
        },
  );
}

/** Whoever moved the branch while this host was away keeps it as it is. The
 * round then says why it ends, before the Hub stops it without a reason. */
export async function requireRoundHead(
  git: Git,
  prepared: Prepared,
  now: () => number,
) {
  if ((await git.head(prepared.branch)) === prepared.baseSha) return;
  if (prepared.patchDigest && (await observePush(git, prepared, now))) return;
  throw new PublicationProblem("failed", BRANCH_MOVED);
}
