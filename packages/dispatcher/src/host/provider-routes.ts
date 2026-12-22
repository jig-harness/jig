import type { RunnerProviderRoutes } from "@jig/protocol/contract";
import { dispatchProvider } from "./dispatch-provider.ts";
import type { HostConfig, RunnerStage } from "./config.ts";
import { outsideRoute } from "./runner-choice.ts";

/** The providers that can serve each stage in a repository with a checkout. */
export function providerRoutes({
  repositories,
  runners,
}: Pick<HostConfig, "repositories" | "runners">): RunnerProviderRoutes {
  const identities = runners.map((runner) => ({
    runner,
    provider: dispatchProvider(runner),
  }));
  return Object.keys(repositories).map((repo) => {
    const providersFor = (stage: RunnerStage) => [
      ...new Set(
        identities
          .filter(({ runner }) => !outsideRoute(runner, { repo, stage }))
          .map(({ provider }) => provider),
      ),
    ];
    return {
      repo,
      pickup: providersFor("pickup"),
      repair: providersFor("repair"),
      followup: providersFor("followup"),
      review: providersFor("review"),
    };
  });
}
