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
  readonly platform: string;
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
type Tested = Pick<Transition, "steps" | "platforms" | "evidence">;

/** Whether this package, or its absence, is what was tested. A package that a
 * host lacks passes only where a step or the evidence says that it was absent:
 * the poller of a step runs on one host, and the others have none. */
const isTested = (
  { absentPackages }: Transition["evidence"],
  component: "integration" | "plugin",
  tested: TestedDigest,
  installed: string | undefined,
): boolean =>
  installed === undefined
    ? tested === "absent-optional" || absentPackages.includes(component)
    : tested === installed;

function isTestedHost(
  evidence: Transition["evidence"],
  host: HostSet,
  { dispatcher, harness, integration, plugins }: RunningSet,
): boolean {
  const { plugin, toolPlugins = {} } = host;
  const tools = [
    ...new Set([...Object.keys(plugins), ...Object.keys(toolPlugins)]),
  ];
  return (
    host.dispatcher === dispatcher &&
    host.harness === harness &&
    isTested(evidence, "integration", host.integration, integration) &&
    (tools.length > 0
      ? tools.every((tool) =>
          isTested(
            evidence,
            "plugin",
            Object.hasOwn(toolPlugins, tool)
              ? (toolPlugins[tool] ?? plugin)
              : plugin,
            Object.hasOwn(plugins, tool) ? plugins[tool] : undefined,
          ),
        )
      : isTested(evidence, "plugin", plugin, undefined))
  );
}

const matching = (
  { steps, platforms, evidence }: Tested,
  set: RunningSet,
  hostsOf: (step: TransitionStep) => readonly HostSet[],
): readonly TransitionStep[] =>
  steps.filter(
    (step) =>
      platforms.includes(set.platform) &&
      step.hub === set.hub &&
      step.hostExchangeVersions.includes(set.exchangeVersion) &&
      step.schemaVersions.includes(set.schemaVersion) &&
      hostsOf(step).some((host) => isTestedHost(evidence, host, set)),
  );

/** The steps at which this set was tested, as the step's own or beside it. None
 * means that the set may not run. */
export const testedAt = (transition: Tested, set: RunningSet) =>
  matching(transition, set, (step) => [step, ...(step.otherHosts ?? [])]);

/** The steps whose own set this is: how far the host itself has come. It can be
 * several, when a step between them changed a package that no host runs. */
export const standsAt = (transition: Tested, set: RunningSet) =>
  matching(transition, set, (step) => [step]);
