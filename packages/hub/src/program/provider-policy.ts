import type { TestPostgres } from "@jig/protocol/contract";
import type { GithubRepository } from "../intake/index.ts";
import type { OfferedWork } from "../storage/index.ts";
import { UNREAD_PROVIDER_POLICY } from "../intake/github-provider-policy.ts";
import { matchesIdleFillSelection } from "./idle-fill-policy.ts";
import { type IssueSource, repoName } from "./issue-offers.ts";

export async function readProviderPolicy(
  source: IssueSource,
  repository: GithubRepository,
  signal: AbortSignal,
) {
  const base = await source.reader.base(
    repository,
    AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  );
  return base.ok
    ? {
        providers: base.value.allowedProviders,
        testPostgres: base.value.testPostgres,
        factoryIdentity: base.value.factoryIdentity,
        holdLabels: base.value.holdLabels,
      }
    : { reason: base.failure.cause ?? UNREAD_PROVIDER_POLICY };
}

export function sameTestPostgres(
  a: TestPostgres | undefined,
  b: TestPostgres | undefined,
): boolean {
  return a === undefined || b === undefined
    ? a === b
    : a.major === b.major &&
        a.urlEnv.length === b.urlEnv.length &&
        a.urlEnv.every((name) => b.urlEnv.includes(name));
}

async function idleFillRefusal(
  source: IssueSource,
  repository: GithubRepository,
  target: OfferedWork["target"],
  policy: Awaited<ReturnType<typeof readProviderPolicy>>,
  signal: AbortSignal,
  launching: boolean,
) {
  if (target.targetKind !== "pickup" || !target.idleFill) return undefined;
  const fill = target.idleFill;
  if (
    repository.idleFill?.readyLabel !== fill.readyLabel ||
    policy.factoryIdentity !== fill.assignee ||
    (launching && fill.assignmentRevision === undefined)
  )
    return "The repository changed its idle pickup policy. This pickup needs a fresh offer.";
  const assignment =
    fill.assignmentRevision !== undefined
      ? { assignee: fill.assignee, revision: fill.assignmentRevision }
      : undefined;
  const evidence = await source.reader.idleFillEvidence?.(
    repository,
    Number(target.itemId),
    fill.readyLabel.toLowerCase(),
    signal,
    assignment,
  );
  const holds = new Set(policy.holdLabels?.map((label) => label.toLowerCase()));
  if (source.pickupLabel) holds.add(source.pickupLabel.toLowerCase());
  if (
    !evidence ||
    !policy.holdLabels ||
    evidence.labels.some((label) => holds.has(label.toLowerCase())) ||
    !matchesIdleFillSelection(repository.idleFill, evidence) ||
    (fill.bugOnly && evidence.type?.toLowerCase() !== "bug")
  )
    return "The issue is no longer marked ready for an idle pickup by a repository writer.";
  return undefined;
}

/** At claim and launch, check that the base still permits every offered
 * provider and asks for the same test database. */
export function providerRefusalFor(source: IssueSource | undefined) {
  return async (offer: OfferedWork, signal: AbortSignal, launching = false) => {
    const repository = source?.repositories.find(
      (repo) => repoName(repo) === offer.repo,
    );
    if (!source || !repository) return UNREAD_PROVIDER_POLICY;
    const policy = await readProviderPolicy(source, repository, signal);
    if (policy.reason) return policy.reason;
    const { providers, testPostgres } = policy;
    const idleRefusal = await idleFillRefusal(
      source,
      repository,
      offer.target,
      policy,
      signal,
      launching,
    );
    if (idleRefusal) return idleRefusal;
    if (
      offer.target.targetKind === "pickup" &&
      !sameTestPostgres(testPostgres, offer.target.testPostgres)
    )
      return "The base branch's dispatch.test_postgres changed. This pickup needs a fresh offer.";
    if (
      providers &&
      (!offer.allowedProviders ||
        offer.allowedProviders.some(
          (provider) => !providers.includes(provider),
        ))
    )
      return "The base branch's dispatch.allowed_providers changed. This offer needs a fresh provider check.";
    return undefined;
  };
}
