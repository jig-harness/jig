// Scope: the one configuration the source's owner keeps of its registries,
// turned from unknown JSON into the registries it names. Within it one
// namespace, and one tracker instance, has one registry: a configuration that
// gives either of them two is refused, as is a key this parser does not know.
// Making every entry point read the same configuration is the callers' part.
import type { Parsed } from "../../core/source-bindings/mode-record.ts";
import {
  locationProblem,
  type RegistryLocation,
} from "../../core/source-bindings/registry-location.ts";
import { idProblem } from "../../core/source-bindings/subjects.ts";
import { type Fields, fieldsOf } from "./answer-fields.ts";

/**
 * What a person recorded after reading one ruleset with a credential that
 * may edit it, and finding that no actor may bypass it. It holds for the
 * ruleset as it was last edited at `updatedAt`, and for no later edit.
 */
export interface RulesetAttestation {
  id: number;
  /** The ruleset's `updated_at` at that time, in ISO 8601 with an offset. */
  updatedAt: string;
}

/** One registry the configuration names. */
export interface ConfiguredRegistry {
  location: RegistryLocation;
  /** The stable ID of the registry's own repository. */
  repositoryId: string;
  rulesetAttestations: readonly RulesetAttestation[];
}

const REGISTRY_KEYS = [
  "forgeId",
  "owner",
  "ownerId",
  "repository",
  "repositoryId",
  "branch",
  "trackerInstanceIds",
  "rulesetAttestations",
];

/** The time `text` names, in epoch milliseconds, or null when it names none. */
export function instantMs(text: unknown): number | null {
  if (typeof text !== "string") return null;
  try {
    return Temporal.Instant.from(text).epochMilliseconds;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/** The first key of `fields` that `known` does not name, as a problem, or null. */
function unknownKey(fields: Fields, known: readonly string[]): string | null {
  const key = Object.keys(fields).find((name) => !known.includes(name));
  return key === undefined ? null : `has an unknown key ${JSON.stringify(key)}`;
}

function attestationProblem(value: unknown): string | null {
  const fields = fieldsOf(value);
  if (fields === null) return "is not an object";
  const unknown = unknownKey(fields, ["id", "updatedAt"]);
  if (unknown !== null) return unknown;
  if (!Number.isSafeInteger(fields.id) || (fields.id as number) <= 0)
    return "has no ruleset id";
  return instantMs(fields.updatedAt) === null
    ? "has no updatedAt in ISO 8601 with an offset"
    : null;
}

/** Why `value` is not a list of attestations, each of another ruleset, or null when it is. */
function attestationsProblem(value: unknown): string | null {
  if (!Array.isArray(value)) return "rulesetAttestations is not a list";
  for (const [index, entry] of value.entries()) {
    const problem = attestationProblem(entry);
    if (problem !== null) return `ruleset attestation ${index + 1} ${problem}`;
  }
  const ids = value.map((entry: RulesetAttestation) => entry.id);
  return new Set(ids).size === ids.length
    ? null
    : "rulesetAttestations names a ruleset twice";
}

function parseRegistry(value: unknown): Parsed<ConfiguredRegistry> {
  const refused = (problem: string) => ({ ok: false as const, problem });
  const fields = fieldsOf(value);
  if (fields === null) return refused("is not an object");
  const unknown = unknownKey(fields, REGISTRY_KEYS);
  if (unknown !== null) return refused(unknown);
  const { repositoryId, rulesetAttestations = [], ...rest } = fields;
  const location = {
    trackerInstanceIds: [],
    ...rest,
    provenance: "operator-config",
  } as unknown as RegistryLocation;
  const place = locationProblem(location);
  if (place !== null) return refused(`names no valid location: ${place}`);
  const id = idProblem(repositoryId);
  if (id !== null) return refused(`has a repositoryId that ${id}`);
  const attested = attestationsProblem(rulesetAttestations);
  if (attested !== null) return refused(`is invalid: ${attested}`);
  return {
    ok: true,
    value: {
      location,
      repositoryId: repositoryId as string,
      rulesetAttestations: rulesetAttestations as RulesetAttestation[],
    },
  };
}

/** The first claim two registries share, a namespace or a tracker instance, as a problem, or null. */
function sharedClaim(registries: readonly ConfiguredRegistry[]): string | null {
  const claims = registries.flatMap(({ location }) => [
    `namespace ${location.ownerId} of forge ${location.forgeId}`,
    ...location.trackerInstanceIds.map((id) => `tracker instance ${id}`),
  ]);
  const shared = claims.find((claim, index) => claims.indexOf(claim) < index);
  return shared === undefined ? null : `two registries cover ${shared}`;
}

/**
 * The registries `value` names: `{ "registries": [ … ] }`, each with its
 * location's fields, its `repositoryId`, and optionally the
 * `trackerInstanceIds` it holds and its `rulesetAttestations`.
 */
export function parseRegistryConfiguration(
  value: unknown,
): Parsed<ConfiguredRegistry[]> {
  const refused = (problem: string) => ({ ok: false as const, problem });
  const fields = fieldsOf(value);
  if (fields === null) return refused("the configuration is not an object");
  const unknown = unknownKey(fields, ["registries"]);
  if (unknown !== null) return refused(`the configuration ${unknown}`);
  if (!Array.isArray(fields.registries))
    return refused("the configuration has no list of registries");
  const registries: ConfiguredRegistry[] = [];
  for (const [index, entry] of fields.registries.entries()) {
    const parsed = parseRegistry(entry);
    if (!parsed.ok) return refused(`registry ${index + 1} ${parsed.problem}`);
    registries.push(parsed.value);
  }
  const shared = sharedClaim(registries);
  return shared === null ? { ok: true, value: registries } : refused(shared);
}
