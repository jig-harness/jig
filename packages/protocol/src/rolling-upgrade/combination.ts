// Scope: whether the packages that a host runs beside this Hub were tested
// together. Only a listed step answers that: two pairs that each work prove
// nothing about the three.
import type {
  HostSet,
  Revocation,
  Transition,
  TransitionStep,
} from "./schemas.ts";

/** What a host reported, with the Hub's own package and schema. */
export interface RunningSet extends HostSet {
  readonly hub: string;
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

export const packagesOf = (
  set: HostSet & { readonly hub?: string },
): readonly string[] => [
  ...(set.hub ? [set.hub] : []),
  set.dispatcher,
  set.harness,
  ...Object.values(set.plugins),
  ...(set.integration ? [set.integration] : []),
];

type Tested = Pick<Transition, "steps" | "platforms">;

const toolsOf = ({ plugins }: HostSet) => Object.keys(plugins);

/** Whether two hosts have the same tools, and both a poller or neither. */
export const sameKind = (one: HostSet, other: HostSet): boolean =>
  toolsOf(one).length === toolsOf(other).length &&
  toolsOf(one).every((tool) => Object.hasOwn(other.plugins, tool)) &&
  (one.integration === undefined) === (other.integration === undefined);

const sameSet = (one: HostSet, other: HostSet): boolean =>
  sameKind(one, other) &&
  one.dispatcher === other.dispatcher &&
  one.harness === other.harness &&
  one.integration === other.integration &&
  toolsOf(one).every((tool) => one.plugins[tool] === other.plugins[tool]);

const matching = (
  { steps, platforms }: Tested,
  set: RunningSet,
  hostsOf: (step: TransitionStep) => readonly HostSet[],
): readonly TransitionStep[] =>
  steps.filter(
    (step) =>
      platforms.includes(set.platform) &&
      step.hub === set.hub &&
      step.hostExchangeVersions.includes(set.exchangeVersion) &&
      step.schemaVersions.includes(set.schemaVersion) &&
      hostsOf(step).some((host) => sameSet(host, set)),
  );

/** The steps at which this set was tested, as a host of the step or beside them.
 * None means that the set may not run. */
export const testedAt = (transition: Tested, set: RunningSet) =>
  matching(transition, set, (step) => [
    ...step.hosts,
    ...(step.otherHosts ?? []),
  ]);

/** The steps whose host this is: how far the host itself has come. It can be
 * several, when a step between them changed a package that this host lacks. */
export const standsAt = (transition: Tested, set: RunningSet) =>
  matching(transition, set, ({ hosts }) => hosts);

/** What a host of this kind runs once it is at `step`. */
export const hostAt = ({ hosts }: TransitionStep, of: HostSet) =>
  hosts.find((host) => sameKind(host, of));
