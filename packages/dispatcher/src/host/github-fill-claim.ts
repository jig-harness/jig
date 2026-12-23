// Scope: the one guarded GitHub assignment made before an idle pickup starts.
import type { Effect, EffectLedger } from "../effects/ledger.ts";
import { githubApi, object } from "../publisher/forge.ts";
import { Unanswered } from "../publisher/problem.ts";
import {
  type PublisherSettings,
  SettingsProblem,
  tokenUse,
} from "../publisher/settings.ts";
import { digestOf } from "../publisher/proposal.ts";
import { momentOf } from "../publisher/tracker.ts";
import type { Grant } from "./hub.ts";
import { IssueIneligible } from "./issue.ts";
import type { Offer } from "./slot.ts";

function route(workId: string) {
  const match = /^issue:github\.com:([1-9]\d{0,15}):([1-9]\d{0,7})$/.exec(
    workId,
  );
  return match && { repoId: Number(match[1]), number: Number(match[2]) };
}

function sourceIssue(
  settings: PublisherSettings,
  repo: string,
  workId: string,
) {
  const issue = route(workId);
  if (!issue || !settings.repositories.includes(repo))
    throw new IssueIneligible(
      "The idle pickup is outside the publisher's repositories",
    );
  const { ask, readable } = githubApi(
    settings.forge.api,
    repo,
    tokenUse.for(settings, repo),
  );
  const { number: itemNumber, repoId } = issue;
  const path = `/issues/${itemNumber}`;
  async function checkRepository(signal?: AbortSignal) {
    const shown = object(readable(await ask("", undefined, "GET", signal)));
    if (shown.id !== repoId || String(shown.full_name).toLowerCase() !== repo)
      throw new IssueIneligible("GitHub answers for another repository");
  }
  function readAnswer(value: unknown) {
    const {
      number,
      assignees,
      labels,
      state,
      updated_at,
      pull_request,
      repository_url,
    } = object(value);
    if (
      number !== itemNumber ||
      pull_request ||
      String(repository_url).toLowerCase() !==
        `${settings.forge.api}/repos/${repo}`.toLowerCase() ||
      !Array.isArray(assignees) ||
      assignees.some((entry) => typeof object(entry).login !== "string") ||
      !Array.isArray(labels) ||
      labels.some((entry) => typeof object(entry).name !== "string")
    )
      throw new Unanswered(
        "GitHub did not prove the issue's identity and assignment",
      );
    return {
      assignees: assignees.map((entry) =>
        String(object(entry).login).toLowerCase(),
      ),
      labels: labels.map((entry) => String(object(entry).name).toLowerCase()),
      state,
      revision: momentOf(updated_at),
    };
  }
  return {
    checkRepository,
    read: async (signal?: AbortSignal) =>
      readAnswer(readable(await ask(path, undefined, "GET", signal))),
    async blocked(signal: AbortSignal) {
      const entries = readable(
        await ask(
          `${path}/dependencies/blocked_by?per_page=100`,
          undefined,
          "GET",
          signal,
        ),
      );
      return (
        !Array.isArray(entries) ||
        entries.length >= 100 ||
        entries.some((entry) => {
          const blocker = object(entry);
          return (
            blocker.state !== "closed" ||
            String(blocker.repository_url).toLowerCase() !==
              `${settings.forge.api}/repos/${repo}`.toLowerCase()
          );
        })
      );
    },
    async assign(assignee: string, signal: AbortSignal) {
      const answer = await ask(
        `${path}/assignees`,
        { assignees: [assignee] },
        "POST",
        signal,
      );
      if (answer.status === 201) return readAnswer(answer.body);
      throw new Unanswered(
        `GitHub answered ${answer.status} to the issue assignment`,
      );
    },
  };
}

const sole = (assignees: readonly string[], assignee: string) =>
  assignees.length === 1 && assignees[0] === assignee;

const proof = (trackerRevision: number, observedAtMs: number) => ({
  applied: {
    kind: "tracker-write-applied" as const,
    trackerRevision,
    observedAtMs,
  },
});

type TrackerEffect = Extract<Effect, { effectKind: "tracker.write" }>;

/** A crash after the write can be settled from the same stable repository and issue. */
export async function observeGithubFillClaim(
  settings: PublisherSettings,
  {
    workId,
    target,
  }: { readonly workId: string; readonly target: TrackerEffect["target"] },
  now: () => number,
) {
  if (
    target.action !== "assign" ||
    !target.assignee ||
    target.sourceInstanceId !== "github.com"
  )
    return undefined;
  const issue = route(workId);
  if (!issue || target.itemId !== String(issue.number)) return undefined;
  // The target namespace is the stable repository ID. Search the opted-in
  // publisher scope to recover its name after a crash without trusting a worker.
  for (const repo of settings.repositories) {
    const github = sourceIssue(settings, repo, workId);
    try {
      await github.checkRepository();
    } catch (error) {
      if (error instanceof IssueIneligible) continue;
      throw error;
    }
    const shown = await github.read();
    return sole(shown.assignees, target.assignee)
      ? proof(shown.revision, now())
      : undefined;
  }
  return undefined;
}

async function performGithubFill(
  settings: PublisherSettings,
  ledger: EffectLedger,
  offer: Offer,
  grant: Grant,
  signal: AbortSignal,
  now: () => number,
) {
  if (offer.target.targetKind !== "pickup" || !offer.target.idleFill)
    throw new IssueIneligible("The offer does not authorize an idle pickup");
  const {
    idleFill: { assignee, readyLabel, assignmentRevision },
    itemId,
  } = offer.target;
  const github = sourceIssue(settings, offer.repo, grant.workId);
  await github.checkRepository(signal);
  if (assignmentRevision === undefined) {
    await assignForPickup(
      github,
      ledger,
      grant,
      { itemId, assignee, readyLabel },
      signal,
      now,
    );
  }
  const current = await github.read(signal);
  if (
    !sole(current.assignees, assignee) ||
    !current.labels.includes(readyLabel.toLowerCase()) ||
    current.state !== "open" ||
    (assignmentRevision !== undefined &&
      current.revision !== assignmentRevision) ||
    (await github.blocked(signal))
  )
    throw new IssueIneligible(
      "The idle pickup changed while the factory took it",
    );
}

async function assignForPickup(
  github: ReturnType<typeof sourceIssue>,
  ledger: EffectLedger,
  grant: Grant,
  {
    itemId,
    assignee,
    readyLabel,
  }: {
    readonly itemId: string;
    readonly assignee: string;
    readonly readyLabel: string;
  },
  signal: AbortSignal,
  now: () => number,
) {
  const result = await ledger.perform(
    grant,
    {
      effectKind: "tracker.write",
      target: {
        action: "assign",
        sourceInstanceId: "github.com",
        itemId,
        assignee,
        bodyDigest: digestOf(assignee),
        bindingAuthorityGeneration: grant.authorityGeneration,
      },
    },
    async () => {
      const shown = await github.read(signal);
      if (
        shown.assignees.length !== 0 ||
        shown.state !== "open" ||
        !shown.labels.includes(readyLabel.toLowerCase()) ||
        (await github.blocked(signal))
      )
        return {
          refused: {
            kind: "tracker-http-rejected",
            httpStatus: 409,
            refusedAtMs: now(),
            reason: "The idle pickup is no longer ready and unassigned",
          },
        };
      const assigned = await github.assign(assignee, signal);
      if (!sole(assigned.assignees, assignee))
        throw new Unanswered(
          "GitHub did not confirm the sole factory assignment",
        );
      const { applied } = proof(assigned.revision, now());
      return { applied: { ...applied, githubAssignmentAcknowledged: true } };
    },
  );
  if (result.state !== "applied" || !result.reported)
    throw new IssueIneligible(
      "The idle pickup's factory assignment is unconfirmed",
    );
}

/** Expected forge failures end this pickup while the ledger retains any uncertain write. */
export async function claimGithubFill(
  ...inputs: Parameters<typeof performGithubFill>
) {
  try {
    await performGithubFill(...inputs);
  } catch (error) {
    if (error instanceof Unanswered || error instanceof SettingsProblem)
      throw new IssueIneligible(error.message);
    throw error;
  }
}
