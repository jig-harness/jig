// Scope: the circuit breaker keys of the sources a Hub reads, by the kind of
// source each belongs to.
import { GRAPHQL_URL } from "../adapters/sources/graphql-transport.ts";
import {
  type BreakerRegistry,
  createRegistry,
} from "../core/breaker-registry.ts";
import { GITHUB_READS } from "./github-source-budget.ts";
import { Refusal } from "./failure.ts";
import { JIRA_SIGN_IN_KEY } from "./jira-standing.ts";
import { ownerKeys } from "./source-owners.ts";
import type { SourcesConfig, TypedSource } from "./sources-config.ts";

export const KEYS = {
  registry: "source-registry",
  github: GITHUB_READS,
  deliveries: "github-deliveries",
  linear: "linear-reads",
  linearBackground: "linear-reads.background",
  linearDelivery: "linear-reads.delivery",
  linearPolling: "linear-reads.polling",
} as const;

export const PROBE_LEASE_MS = 15_000;
const BACKOFF = { baseMs: 30_000, capMs: 900_000 } as const;

/** The breaker keys of the configured sources, each with the safe check the
 * operator declares. Refused here, a wrong entry stops a start before it fences
 * the running Hub: `readConfig` asks this first. */
export function breakerRegistry(config: SourcesConfig): BreakerRegistry {
  const declared = new Map(
    (config.breakers ?? []).map(({ key, safeCheck }) => [key, safeCheck]),
  );
  const entry = (key: string, destination: string) => ({
    key,
    scopeId: key,
    destination,
    safeCheck: declared.get(key) ?? true,
    backoff: BACKOFF,
    probeLeaseMs: PROBE_LEASE_MS,
  });
  const perOwner = (base: string, destination: string) =>
    ownerKeys(config, base).map((key) => entry(key, destination));
  // A kind keeps its keys also while no source of it is configured.
  const byKind = {
    github: [
      ...perOwner(KEYS.registry, "https://api.github.com"),
      ...perOwner(KEYS.github, GRAPHQL_URL.github),
      entry(KEYS.deliveries, "https://api.github.com/app/hook/deliveries"),
    ],
    linear: [entry(KEYS.linear, GRAPHQL_URL.linear)],
  } satisfies Record<TypedSource["kind"], unknown>;
  // No kind of source yet: only its sign-in sends requests.
  const signIn = entry(JIRA_SIGN_IN_KEY, "https://auth.atlassian.com");
  const registry = createRegistry([...Object.values(byKind).flat(), signIn]);
  if (!registry.ok) throw new Refusal("invalid-configuration", registry);
  for (const key of declared.keys())
    if (registry.value.get(key) === undefined)
      throw new Refusal(
        "invalid-configuration",
        undefined,
        "sources.breakers names a key this Hub does not register",
      );
  return registry.value;
}
