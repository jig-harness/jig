// Scope: the circuit breaker keys of the sources a Hub reads, by the kind of
// source each belongs to.
import { GRAPHQL_URL } from "../adapters/sources/graphql-transport.ts";
import {
  type BreakerRegistry,
  createRegistry,
} from "../core/breaker-registry.ts";
import { GITHUB_READS } from "./github-source-budget.ts";
import { Refusal } from "./failure.ts";
import { ownerKeys } from "./source-owners.ts";
import {
  jiraBase,
  type SourcesConfig,
  type TypedSource,
} from "./sources-config.ts";

export const KEYS = {
  registry: "source-registry",
  github: GITHUB_READS,
  deliveries: "github-deliveries",
  linear: "linear-reads",
  linearBackground: "linear-reads.background",
  linearDelivery: "linear-reads.delivery",
  linearPolling: "linear-reads.polling",
  jira: "jira-reads",
} as const;

type JiraSite = Pick<NonNullable<SourcesConfig["jira"]>, "cloudId">;

/** The breaker key of one Jira Cloud site, scoped to its immutable cloud ID. */
export const jiraKey = ({ cloudId }: JiraSite) => `${KEYS.jira}.${cloudId}`;

/** The budget keys of one Jira Cloud site, scoped to its immutable cloud ID. */
export const jiraKeys = (site: JiraSite) => {
  const all = jiraKey(site);
  return {
    all,
    background: `${all}.background`,
    delivery: `${all}.delivery`,
    polling: `${all}.polling`,
  } as const;
};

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
  // GitHub and Linear keep their keys also while no source of them is
  // configured. A Jira site has an address of its own, so its key needs one.
  const byKind = {
    github: [
      ...perOwner(KEYS.registry, "https://api.github.com"),
      ...perOwner(KEYS.github, GRAPHQL_URL.github),
      entry(KEYS.deliveries, "https://api.github.com/app/hook/deliveries"),
    ],
    linear: [entry(KEYS.linear, GRAPHQL_URL.linear)],
    jira: config.jira
      ? [entry(jiraKey(config.jira), jiraBase(config.jira))]
      : [],
  } satisfies Record<TypedSource["kind"], unknown>;
  const registry = createRegistry(Object.values(byKind).flat());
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
