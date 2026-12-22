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
    ? { providers: base.value.allowedProviders }
    : { reason: base.failure.cause ?? UNREAD_PROVIDER_POLICY };
}

/** At claim and launch, the current base policy must permit every provider
 * the dispatcher could select from the offer. */
export function providerRefusalFor(source: IssueSource | undefined) {
  return async (offer: OfferedWork, signal: AbortSignal) => {
    const repository = source?.repositories.find(
      (repo) => repoName(repo) === offer.repo,
    );
    if (!source || !repository) return UNREAD_PROVIDER_POLICY;
    const policy = await readProviderPolicy(source, repository, signal);
    if (policy.reason) return policy.reason;
    const { providers } = policy;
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
