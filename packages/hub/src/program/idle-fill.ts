// Scope: consider the optional idle lane after the ordinary pickup pass.
import type { GithubRepository } from "../intake/index.ts";
import type { PickupIssue } from "../storage/index.ts";
import type { PickupQuery } from "../storage/pickups.ts";
import { hostChoice, offerToHost } from "./host-choice.ts";
import { matchesIdleFill } from "./idle-fill-policy.ts";
import { pickupTerms, repoName, repositorySubject } from "./issue-offers.ts";
import { issueNames } from "./pickup-input.ts";
import type { PickupOptions } from "./pickups.ts";

const READ_MS = 15_000;

function mayFill(
  issue: PickupIssue,
  normalLabel: string | undefined,
  repoId: string,
) {
  const { item } = issue;
  return (
    issue.current &&
    !issue.hold &&
    !issue.stopped &&
    !issue.offer &&
    !issue.attempt &&
    issue.remaining !== 0 &&
    item.assignees.length <= 1 &&
    (item.assignees.length !== 0 || item.presence.assignee === "null") &&
    !item.labels.includes(normalLabel ?? "") &&
    item.families.blockedBy?.coverage === "complete" &&
    issue.blockers.every(
      (blocker) =>
        blocker.state === "closed" &&
        blocker.partition === item.partition &&
        blocker.item.startsWith(`[${JSON.stringify(repoId)},`),
    )
  );
}

/** A round or follow-up that has room takes precedence over idle pickups. */
function pullWorkCanStart(options: PickupOptions) {
  const { storage, source, clock } = options;
  const choices = hostChoice(storage, clock.wallMs());
  return source.repositories.some((repository) => {
    const { forgeId, reader } = source;
    const repo = repoName(repository);
    const policy = reader.knownBase?.(repository)?.allowedProviders;
    return (
      storage
        .roundsToOffer(forgeId, repository.repositoryId)
        .some(
          (workId) =>
            choices.pick(
              repo,
              undefined,
              workId,
              false,
              storage.roundStage(workId) ?? "repair",
              policy,
            ).host,
        ) ||
      storage
        .followupsToOffer(forgeId, repository.repositoryId)
        .some(
          (workId) =>
            choices.pick(repo, undefined, workId, false, "followup", policy)
              .host,
        )
    );
  });
}

export function createIdleFill(
  options: PickupOptions,
  readBlockers: (
    names: ReturnType<typeof issueNames>,
    query: PickupQuery,
    unread: readonly string[],
    signal: AbortSignal,
  ) => Promise<void>,
) {
  const { source, storage, clock, label, random, priorities } = options;
  const repositories = source.repositories.filter(
    ({ idleFill }) => idleFill !== undefined,
  );
  const names = issueNames(source);

  async function offerIn(
    repository: GithubRepository,
    signal: AbortSignal,
    ordinaryReady: () => boolean,
  ) {
    const { idleFill: policy, repositoryId } = repository;
    if (!policy || storage.idleFillInFlight(repositoryId) >= policy.limit)
      return;
    const repo = repoName(repository);
    if (
      !hostChoice(storage, clock.wallMs()).pick(
        repo,
        undefined,
        undefined,
        false,
        "pickup",
        undefined,
        undefined,
        true,
      ).host
    )
      return;
    const query = {
      partition: names.partition,
      repositoryIds: [repositoryId],
      label: policy.readyLabel,
      workIdOf: names.workIdOf,
    };
    await readBlockers(
      names,
      query,
      storage.unreadPickupBlockers(query),
      signal,
    );
    const { issues } = storage.pickupWork(query);
    const candidates = issues
      .filter((issue) => mayFill(issue, label, repositoryId))
      .sort(
        (a, b) =>
          (a.item.priority ?? 5) - (b.item.priority ?? 5) ||
          a.workId.localeCompare(b.workId, "en", { numeric: true }),
      );
    if (!candidates.length || signal.aborted) return;
    const binding = await source.scope.check(
      repositorySubject(source, repository),
      false,
      signal,
    );
    if (binding.kind !== "served") return;
    const answer = await source.reader.base(repository, signal);
    if (!answer.ok || !answer.value.factoryIdentity || !answer.value.holdLabels)
      return;
    await offerCandidates(repository, candidates, answer.value, {
      signal,
      ordinaryReady,
    });
  }

  function recordOffer(
    candidate: PickupIssue,
    base: import("../intake/index.ts").ManagedBase,
    idleFill: NonNullable<Parameters<typeof pickupTerms>[2]["idleFill"]>,
    limit: number,
    signal: AbortSignal,
  ) {
    const resolved = names.resolve(candidate.item.item);
    const { repository, number } = resolved;
    const repo = repoName(repository);
    const { watermark, evaluation } = candidate;
    return offerToHost(
      options,
      {
        repo,
        workId: candidate.workId,
        allowedProviders: base.allowedProviders,
        testPostgres: base.testPostgres,
        idleFill: true,
      },
      (host, lifetimeMs) =>
        storage.offerWork(
          {
            ...pickupTerms(resolved, host, {
              ...base,
              offerId: random(16).toString("hex"),
              watermark,
              repo,
              number,
              idleFill,
            }),
            lifetimeMs,
            idleFillLimit: limit,
            evaluated: {
              generation: evaluation,
              pickupPosition: Number.MAX_SAFE_INTEGER,
            },
          },
          signal,
        ),
    );
  }

  async function candidatePin(
    { item, workId }: PickupIssue,
    {
      repository,
      excludedByLabel,
      order,
      signal,
      policy,
      factoryIdentity,
    }: {
      readonly repository: GithubRepository;
      readonly excludedByLabel: (labels: readonly string[]) => boolean;
      readonly order: import("./priorities.ts").PriorityOrder | undefined;
      readonly signal: AbortSignal;
      readonly policy: NonNullable<GithubRepository["idleFill"]>;
      readonly factoryIdentity: string;
    },
  ) {
    if (excludedByLabel(item.labels)) return undefined;
    const number = names.nameOf(item.item).number;
    const inCoreObjective =
      order?.placeOf(item, repoName(repository)).lane === "core";
    if (item.priority !== 1 && item.priority !== 2 && !inCoreObjective)
      return undefined;
    const [assignedTo] = item.assignees;
    const assignmentRevision =
      assignedTo === factoryIdentity
        ? storage.idleFillAssignmentRevision(workId, factoryIdentity)
        : undefined;
    if (assignedTo !== undefined && assignmentRevision === undefined)
      return undefined;
    const assignment =
      assignmentRevision === undefined
        ? undefined
        : { assignee: factoryIdentity, revision: assignmentRevision };
    const evidence = await source.reader.idleFillEvidence?.(
      repository,
      Number(number),
      policy.readyLabel.toLowerCase(),
      signal,
      assignment,
    );
    if (
      !evidence ||
      excludedByLabel(evidence.labels) ||
      !matchesIdleFill(policy, {
        ...evidence,
        priority: item.priority,
        inCoreObjective,
      })
    )
      return undefined;
    return {
      assignee: factoryIdentity,
      readyLabel: policy.readyLabel,
      ...(assignment ? { assignmentRevision: assignment.revision } : {}),
      ...(item.priority === 2 && !inCoreObjective
        ? { bugOnly: true as const }
        : {}),
    };
  }

  async function offerCandidates(
    repository: GithubRepository,
    candidates: readonly PickupIssue[],
    base: import("../intake/index.ts").ManagedBase,
    {
      signal,
      ordinaryReady,
    }: { readonly signal: AbortSignal; readonly ordinaryReady: () => boolean },
  ) {
    const { idleFill: policy } = repository;
    const { factoryIdentity, holdLabels } = base;
    if (!policy || !factoryIdentity || !holdLabels) return;
    const excluded = new Set(holdLabels.map((label) => label.toLowerCase()));
    if (label) excluded.add(label.toLowerCase());
    const excludedByLabel = (labels: readonly string[]) =>
      labels.some((entry) => excluded.has(entry.toLowerCase()));
    const order = priorities?.order();
    for (const candidate of candidates) {
      if (
        signal.aborted ||
        storage.idleFillInFlight(repository.repositoryId) >= policy.limit
      )
        return;
      const pin = await candidatePin(candidate, {
        repository,
        excludedByLabel,
        order,
        signal,
        policy,
        factoryIdentity,
      });
      if (!pin) continue;
      if (ordinaryReady() || pullWorkCanStart(options)) return;
      const stored = await recordOffer(
        candidate,
        base,
        pin,
        policy.limit,
        signal,
      );
      if (stored !== true) return;
    }
  }

  return repositories.length === 0
    ? undefined
    : async (signal: AbortSignal, ordinaryReady: () => boolean) => {
        if (pullWorkCanStart(options)) return;
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]);
        for (const repository of repositories)
          await offerIn(repository, bounded, ordinaryReady);
      };
}
