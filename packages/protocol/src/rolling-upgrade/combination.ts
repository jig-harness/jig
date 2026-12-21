// Scope: whether the packages that a host runs beside this Hub were tested
// together. Only a listed step answers that: two pairs that each work prove
// nothing about the three.
import type {
  Revocation,
  TestedDigest,
  Transition,
  TransitionStep,
} from "./schemas.ts";

/** What a host reported, with the Hub's own package and schema. */
export interface RunningSet {
  readonly hub: string;
  readonly dispatcher: string;
  readonly harness: string;
  /** Each installed tool's plugin. */
  readonly plugins: Readonly<Record<string, string>>;
  readonly integration?: string;
  readonly exchangeVersion: number;
  readonly schemaVersion: number;
}

export interface Revoked {
  readonly what: string;
  readonly revocationId: string;
}

/** The first of these that a revocation names. */
export function revokedBy(
  revocations: readonly Revocation[],
  named: {
    readonly components?: readonly string[];
    readonly manifests?: readonly string[];
    readonly transitions?: readonly string[];
  },
): Revoked | undefined {
  for (const revocation of revocations) {
    const what =
      named.components?.find((d) => revocation.componentDigests.includes(d)) ??
      named.manifests?.find((d) => revocation.manifestDigests.includes(d)) ??
      named.transitions?.find((t) => revocation.transitionIds.includes(t));
    if (what !== undefined)
      return { what, revocationId: revocation.revocationId };
  }
  return undefined;
}

export const packagesOf = (set: RunningSet): readonly string[] => [
  set.hub,
  set.dispatcher,
  set.harness,
  ...Object.values(set.plugins),
  ...(set.integration ? [set.integration] : []),
];

type HostSet = Pick<
  TransitionStep,
  "dispatcher" | "harness" | "plugin" | "integration" | "toolPlugins"
>;

const testedPlugin = (host: HostSet, tool: string): TestedDigest =>
  host.toolPlugins && Object.hasOwn(host.toolPlugins, tool)
    ? (host.toolPlugins[tool] ?? host.plugin)
    : host.plugin;

const isTestedHost = (host: HostSet, set: RunningSet): boolean =>
  host.dispatcher === set.dispatcher &&
  host.harness === set.harness &&
  (set.integration === undefined || host.integration === set.integration) &&
  Object.entries(set.plugins).every(
    ([tool, digest]) => testedPlugin(host, tool) === digest,
  );

/** The steps that list exactly this set. A set can stand in several, when a step
 * between them changed a package that no host runs. */
export const stepsOf = (
  { steps }: Pick<Transition, "steps">,
  set: RunningSet,
): readonly TransitionStep[] =>
  steps.filter(
    (step) =>
      step.hub === set.hub &&
      step.hostExchangeVersions.includes(set.exchangeVersion) &&
      step.schemaVersions.includes(set.schemaVersion) &&
      [step, ...(step.otherHosts ?? [])].some((host) =>
        isTestedHost(host, set),
      ),
  );
