import type { TestPostgres } from "@jig/protocol/contract";
import type { GithubRepository } from "../intake/index.ts";
import type { OfferedWork } from "../storage/index.ts";
import { UNREAD_PROVIDER_POLICY } from "../intake/github-provider-policy.ts";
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

/** At claim and launch, check that the base still permits every offered
 * provider and asks for the same test database. */
export function providerRefusalFor(source: IssueSource | undefined) {
  return async (offer: OfferedWork, signal: AbortSignal) => {
    const repository = source?.repositories.find(
      (repo) => repoName(repo) === offer.repo,
    );
    if (!source || !repository) return UNREAD_PROVIDER_POLICY;
    const policy = await readProviderPolicy(source, repository, signal);
    if (policy.reason) return policy.reason;
    const { providers, testPostgres } = policy;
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
