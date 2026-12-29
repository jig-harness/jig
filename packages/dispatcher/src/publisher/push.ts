// Scope: observe and send one prepared push under the publisher's effect ledger.
import type { PublicationPreview } from "@jig/protocol/contract";
import { hubMark } from "@jig/protocol/hub-mark";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { previewOf, requireUnguarded } from "./dashboard-preview.ts";
import type { AppliedProof } from "./effects.ts";
import type { githubForge, ShownPull } from "./forge.ts";
import { type gitRepository, workflowPaths } from "./git.ts";
import type { guardPickupBody } from "./pickup-close.ts";
import { pullMark } from "./marks.ts";
import { requireRoundComparison, requireRoundPush } from "./prepare-round.ts";
import { isDriven } from "@jig/protocol/earlier-line";
import { PublicationProblem, Unanswered } from "./problem.ts";
import { MOVED as BRANCH_MOVED } from "./git.ts";
import { digestOf, type PublicationClaim } from "./proposal.ts";
import type { Prepared, Publication } from "./publications.ts";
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

/** Re-prepare a pickup with an expanded protected-files preview and new ID. The
 * list only grows: a policy that goes back to an earlier list would otherwise
 * bring back a question that the Hub knows already, and an old answer to it. */
export function reprepareProtected(
  publication: Publication,
  prepared: Prepared,
  preview: NonNullable<Prepared["preview"]>,
): Prepared {
  const { id: previousId, version: _version, ...content } = prepared;
  const protectedFiles = [
    ...new Set([
      ...(prepared.preview?.protectedFiles ?? []),
      ...preview.protectedFiles,
    ]),
  ].sort();
  const { digest: _digest, ...shown } = { ...preview, protectedFiles };
  const next = publication.prepare({
    ...content,
    protectedFiles,
    preview: { ...shown, digest: digestOf(publicationPreviewBytes(shown)) },
  });
  if (next.id === previousId) throw person("protected-files-changed");
  return next;
}

/** Run `step` and re-ask approval whenever protected files expand before push. */
export async function pushWithRecheck(
  initial: Prepared,
  step: (prepared: Prepared) => Promise<void>,
  reprepare: (
    prepared: Prepared,
    preview: NonNullable<Prepared["preview"]>,
  ) => Promise<Prepared>,
): Promise<Prepared> {
  let current = initial;
  for (;;) {
    try {
      await step(current);
      return current;
    } catch (error) {
      if (!(error instanceof ProtectedFilesChanged)) throw error;
      current = await reprepare(current, error.preview);
    }
  }
}

/** Raised when the base branch now protects a file the person did not approve. */
class ProtectedFilesChanged extends Error {
  readonly preview: PublicationPreview;
  constructor(preview: PublicationPreview) {
    super("The base branch now protects a file the person did not approve");
    this.preview = preview;
  }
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
    throw person("default-branch-changed");
  const config = await alone(async () => {
    await git.prepare(prepared.baseBranch, prepared.baseSha);
    return await git.publicationPolicy();
  });
  const current = previewOf(prepared, config, prepared.preview?.diff);
  const approved = prepared.preview;
  if (!approved || !current) throw person("protected-files-changed");
  if (current.digest === approved.digest) return;
  const seen = new Set(approved.protectedFiles);
  if (current.protectedFiles.every((path) => seen.has(path))) return;
  throw new ProtectedFilesChanged(current);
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
    throw person("base-changed");
  const head = await git.head(prepared.branch);
  if (!head) throw person("branch-absent");
  if (head !== prepared.commit) throw person("branch-moved");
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
  if (blocked !== undefined) throw person("workflow-push-right", blocked);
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
      // After the hand-over only the remote could say what a failure meant.
      await git.requireCommit(commit, baseSha);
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
          if (decision) await checkApprovedBase(claim, prepared, options);
          else if (options.checkUnguarded)
            await options.alone(() => requireUnguarded(git, prepared));
        },
  );
}

/** Open the draft pull request for an already-pushed prepared commit. */
export async function openPreparedPull(
  work: Work,
  prepared: Prepared,
  {
    git,
    forge,
    directory,
    instanceId,
    now,
    opened,
    openedAs,
    guardedBody,
    recovering = false,
  }: {
    git: Git;
    forge: Forge;
    directory: string;
    instanceId: string;
    now: () => number;
    opened: (prepared: Prepared) => Promise<AppliedProof | undefined>;
    openedAs: (shown: ShownPull) => AppliedProof;
    guardedBody: ReturnType<typeof guardPickupBody>;
    recovering?: boolean;
  },
): Promise<number> {
  const { request } = work;
  const { repo, branch, baseBranch, title, body } = prepared;
  const mark = `${pullMark(directory, prepared.id)}\n${hubMark(instanceId)}`;
  const draft = { ...prepared, body: `${body}\n\n${mark}` };
  let existing: ShownPull | undefined;
  const check = async () => {
    existing = await forge.find(prepared);
    if (existing) {
      const marked = await opened(prepared);
      if (
        marked?.kind !== "forge-write-applied" ||
        marked.forgeRecordId !== String(existing.number)
      )
        throw person("another-pull");
    }
    await requireApprovedHead(request.claim, prepared, { git, forge });
  };
  let alreadyOpened: AppliedProof | undefined;
  const look = async () => {
    if (recovering) await check();
    else alreadyOpened = await opened(prepared);
  };
  const checkBeforeOpen = async () => {
    if (recovering) await check();
    if (
      !existing &&
      !alreadyOpened &&
      (await guardedBody(request, prepared)) !== body
    )
      throw person(
        "issue-changed",
        "The draft would close an issue that may still owe operator steps",
      );
  };
  const proof = await carryOut(
    work,
    {
      effectKind: "forge.write",
      target: {
        action: "pr-open",
        repo,
        baseBranch,
        headBranch: branch,
        titleDigest: digestOf(title),
        bodyDigest: digestOf(body),
        bindingAuthorityGeneration: request.claim.authorityGeneration,
      },
    },
    `Opening the pull request of ${branch}`,
    look,
    async () => {
      if (recovering && existing) return { applied: openedAs(existing) };
      const result = recovering
        ? await forge.create(draft)
        : await forge.open(draft);
      return result.kind === "open"
        ? { applied: openedAs(result.shown) }
        : {
            refused: {
              kind: "forge-http-rejected",
              httpStatus: result.status,
              refusedAtMs: now(),
              reason: `GitHub answered ${result.status}`,
            },
          };
    },
    checkBeforeOpen,
  );
  return Number((proof as { forgeRecordId?: string }).forgeRecordId);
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
