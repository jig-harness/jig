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
  CLOUD_ID,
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

export interface BreakerKeyWarning {
  readonly key: string;
  readonly activeKey: string;
  readonly applied: boolean;
}

const isStaleJiraKey = (key: string, activeKey: string) =>
  key !== activeKey &&
  key.startsWith(`${KEYS.jira}.`) &&
  CLOUD_ID.test(key.slice(KEYS.jira.length + 1));

function checkDeclaredKeys(
  declared: ReadonlyMap<string, boolean>,
  registry: BreakerRegistry,
  activeJiraKey: string | undefined,
  onWarning?: (warning: BreakerKeyWarning) => void,
) {
  for (const key of declared.keys()) {
    if (registry.get(key) !== undefined) continue;
    if (activeJiraKey !== undefined && key === KEYS.jira) {
      onWarning?.({
        key,
        activeKey: activeJiraKey,
        applied: !declared.has(activeJiraKey),
      });
      continue;
    }
    if (activeJiraKey !== undefined && isStaleJiraKey(key, activeJiraKey)) {
      onWarning?.({ key, activeKey: activeJiraKey, applied: false });
      continue;
    }
    throw new Refusal(
      "invalid-configuration",
      undefined,
      "sources.breakers names a key this Hub does not register",
    );
  }
}

/** The breaker keys of the configured sources, each with the safe check the
 * operator declares. Refused here, a wrong entry stops a start before it fences
 * the running Hub: `readConfig` asks this first. While Jira is configured, the
 * legacy unscoped `jira-reads` entry applies to the active site key unless that
 * site key is explicitly declared, and a previous site key `jira-reads.<old>`
 * is ignored with a warning instead of refusing startup. */
export function breakerRegistry(
  config: SourcesConfig,
  onWarning?: (warning: BreakerKeyWarning) => void,
): BreakerRegistry {
  const declared = new Map(
    (config.breakers ?? []).map(({ key, safeCheck }) => [key, safeCheck]),
  );
  const activeJiraKey = config.jira ? jiraKey(config.jira) : undefined;
  const safeCheckOf = (key: string) =>
    declared.get(key) ??
    (key === activeJiraKey ? declared.get(KEYS.jira) : undefined) ??
    true;
  const entry = (key: string, destination: string) => ({
    key,
    scopeId: key,
    destination,
    safeCheck: safeCheckOf(key),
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
    jira:
      config.jira && activeJiraKey
        ? [entry(activeJiraKey, jiraBase(config.jira))]
        : [],
  } satisfies Record<TypedSource["kind"], unknown>;
  const registry = createRegistry(Object.values(byKind).flat());
  if (!registry.ok) throw new Refusal("invalid-configuration", registry);
  checkDeclaredKeys(declared, registry.value, activeJiraKey, onWarning);
  return registry.value;
}
