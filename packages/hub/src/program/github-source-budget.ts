import type { BudgetWait } from "../adapters/window-budget.ts";
import {
  createGithubBudget,
  type GithubResource,
  githubShares,
} from "../adapters/sources/github-budget.ts";
import type { HttpOptions } from "../adapters/sources/http.ts";
import { ownerKey } from "./source-owners.ts";
import type { SourcesConfig } from "./sources-config.ts";

export const GITHUB_READS = "github-reads";
export const repositoryBudgetKey = (key: string, id: string) =>
  `${key}.repo.${id}`;

export function githubBudgetLimits(config: SourcesConfig) {
  const limits: Record<string, number> = {};
  const parents = new Map<string, string>();
  const probes = new Map<string, string>();
  const { github } = config;
  for (const { ownerId } of github?.owners ?? []) {
    const key = ownerKey(config, GITHUB_READS, ownerId);
    const ids =
      github?.repositories
        .filter((repository) => repository.ownerId === ownerId)
        .map((repository) => repository.repositoryId) ?? [];
    const shares = githubShares(github?.callsPerHour ?? 0, ids);
    limits[key] = shares.reserve;
    for (const [id, limit] of Object.entries(shares.repositories)) {
      const repositoryKey = repositoryBudgetKey(key, id);
      limits[repositoryKey] = limit;
      parents.set(repositoryKey, key);
      if (limit > 0 && !probes.has(key)) probes.set(key, repositoryKey);
    }
    if (!probes.has(key)) {
      const probe = `${key}.probe`;
      limits[probe] = 0;
      parents.set(probe, key);
      probes.set(key, probe);
    }
  }
  return { limits, parents, probes };
}

type Activity = "background" | "priority";
type Resource = GithubResource | "hub";
type Wait = {
  readonly ownerId: string;
  readonly repositoryId: string | null;
  readonly activity: Activity;
  readonly resource: Resource;
  readonly retryAtMs: number;
};

export function githubSourceBudget(config: SourcesConfig, now: () => number) {
  const budgets = new Map(
    config.github?.owners.map(({ ownerId }) => [
      ownerId,
      createGithubBudget(now),
    ]),
  );
  const waits = new Map<string, Wait>();
  const repos = config.github?.repositories ?? [];
  const { limits } = githubBudgetLimits(config);

  function record(wait: Wait) {
    const key = JSON.stringify([
      wait.ownerId,
      wait.repositoryId,
      wait.resource,
      wait.activity,
    ]);
    const prior = waits.get(key);
    if (!prior || prior.retryAtMs < wait.retryAtMs) waits.set(key, wait);
  }

  return {
    exhausted({ source, retryAtMs }: BudgetWait) {
      for (const ownerId of budgets.keys()) {
        const key = ownerKey(config, GITHUB_READS, ownerId);
        if (source === key)
          record({
            ownerId,
            repositoryId: null,
            resource: "hub",
            activity: "priority",
            retryAtMs,
          });
        const repository = repos.find(
          ({ repositoryId }) =>
            source === repositoryBudgetKey(key, repositoryId),
        );
        if (repository)
          record({
            ownerId,
            repositoryId: repository.repositoryId,
            resource: "hub",
            activity: "background",
            retryAtMs,
          });
      }
    },
    http(ownerId: string): Pick<HttpOptions, "githubBudget" | "onGithubWait"> {
      const budget = budgets.get(ownerId);
      if (!budget) return {};
      return {
        githubBudget: budget,
        onGithubWait(request, resource, retryAtMs) {
          const key = ownerKey(config, GITHUB_READS, ownerId);
          const repository = repos.find(
            ({ repositoryId }) =>
              request.budgetKey === repositoryBudgetKey(key, repositoryId),
          );
          record({
            ownerId,
            repositoryId: repository?.repositoryId ?? null,
            resource,
            activity: request.priority ? "priority" : "background",
            retryAtMs,
          });
        },
      };
    },
    health(repositoryIds: readonly string[]) {
      const result = [];
      const visible = new Set(repositoryIds);
      const owners = new Set(
        repos
          .filter(({ repositoryId }) => visible.has(repositoryId))
          .map(({ ownerId }) => ownerId),
      );
      for (const [key, wait] of waits) {
        if (wait.retryAtMs <= now()) {
          waits.delete(key);
          continue;
        }
        if (
          !owners.has(wait.ownerId) ||
          (wait.repositoryId !== null && !visible.has(wait.repositoryId))
        )
          continue;
        const ownerBudget = ownerKey(config, GITHUB_READS, wait.ownerId);
        const limit =
          limits[
            wait.repositoryId === null
              ? ownerBudget
              : repositoryBudgetKey(ownerBudget, wait.repositoryId)
          ];
        const usage =
          wait.resource === "hub"
            ? { limit, used: limit }
            : budgets.get(wait.ownerId)?.usage(wait.resource);
        result.push({
          ...wait,
          limit: usage?.limit ?? null,
          used: usage?.used ?? null,
        });
      }
      return result;
    },
  };
}
