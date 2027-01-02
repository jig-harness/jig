// Scope: what this machine's operator says of the owners' registries. A hub
// may keep an owner's registry at a place neither the naming convention nor a
// forge property shows, so what is found there proves nothing until the
// operator has said, for that owner, which registry it is or that there is
// none. GitHub may also hide a registry from this credential, so the word that
// there is none is the operator's own and is taken where none is found. Silence about an owner refuses, and no other registry is searched for.
// That statement is one file beside the installation record, trusted under the
// same rules, and never read from a checkout.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ConfiguredRegistry,
  parseRegistryConfiguration,
} from "@jig/hub/source-bindings";
import type { Place } from "../installed.ts";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import {
  closed,
  fields,
  listOf,
  literal,
  parseJson,
  type Read,
  text,
} from "../shape.ts";
import { readTrusted } from "../trusted-file.ts";
import type { Repository } from "./discovery.ts";
import { GITHUB } from "./github.ts";

const REGISTRIES_FILE = "registries.json";

const NONE_KEY = "ownersWithoutRegistry";

/** One owner of whom the operator says that no hub keeps a registry for it. */
const ownerWithoutRegistry = closed({
  forgeId: literal(GITHUB),
  owner: text(/^[A-Za-z0-9_-]{1,100}$/),
  ownerId: text(/^[1-9]\d{0,18}$/),
});

/** What the operator said: where registries are, and which owners have none. */
export interface OperatorStatement {
  /** The file that says it, for a refusal that asks for a further line. */
  readonly file: string;
  readonly registries: readonly ConfiguredRegistry[];
  readonly ownersWithoutRegistry: readonly Read<typeof ownerWithoutRegistry>[];
}

const unverified = (problem: string): Refusal =>
  refuse("authority-unverified", problem);

/**
 * Why the operator's statement leaves open where the registry of the owner of
 * `repository` is, or nothing when it names one, or says there is none and
 * none was `found`. What to write comes first, because a refusal's reason is
 * cut at a fixed length.
 */
export function silenceProblem(
  { file, registries, ownersWithoutRegistry }: OperatorStatement,
  { owner, ownerId: id }: Repository,
  found: ConfiguredRegistry | undefined,
): string | undefined {
  const ownerId = String(id);
  if (registries.some(({ location }) => location.ownerId === ownerId))
    return undefined;
  const saysNone = ownersWithoutRegistry.some(
    (stated) => stated.ownerId === ownerId,
  );
  if (found === undefined) {
    const entry = JSON.stringify({ forgeId: GITHUB, owner, ownerId });
    return saysNone
      ? undefined
      : `${file} says nothing of this owner; ask the owner first, and only if nobody runs a hub for it, state that by adding ${entry} to "${NONE_KEY}"; jig then works here even where GitHub hides a registry from you; if there is one, name it under "registries": a hub may keep it under another name or on another branch, which is not searched for`;
  }
  const { repository, branch } = found.location;
  const shown = `${owner}/${repository} (repositoryId ${found.repositoryId}) on ${branch}`;
  return saysNone
    ? `${file} says that ${owner} has no registry, but there is one at ${shown}; take ${owner} out of "${NONE_KEY}" and name its registry under "registries"`
    : `${file} does not name the registry of ${owner} (ownerId ${ownerId}); name it under "registries": ${shown}, unless a hub keeps it elsewhere, under another name or on another branch, which is not searched for; ask whoever runs a hub for ${owner}`;
}

/** What the operator says of the registries; a file that is missing or not readable as such a statement refuses. */
export function operatorStatement(place: Place): Outcome<OperatorStatement> {
  const file = join(dirname(place.recordPath), REGISTRIES_FILE);
  if (!existsSync(file))
    return unverified(
      `${file} does not exist, so nothing says where a hub keeps an owner's registry; write {"registries":[],"${NONE_KEY}":[]} to it, with each owner's registry in the first list and each owner that has none in the second`,
    );
  const bytes = readTrusted(file, "the registry configuration", place.caller);
  if (!bytes.ok) return unverified(bytes.reason);
  const json = parseJson(
    bytes.value.toString("utf8"),
    (value) => ({ ok: true, value }),
    "configuration",
  );
  if (!json.ok) return unverified(`${file} is not JSON`);
  const whole = fields(json.value, "configuration");
  const { [NONE_KEY]: none = [], ...rest } = whole.ok ? whole.value : {};
  const read = parseRegistryConfiguration(whole.ok ? rest : json.value);
  if (!read.ok) return unverified(`${file}: ${read.problem}`);
  const without = listOf(ownerWithoutRegistry)(none, NONE_KEY);
  if (!without.ok) return unverified(`${file}: ${without.at} is not valid`);
  const foreign = read.value.find(
    ({ location }) => location.forgeId !== GITHUB,
  );
  if (foreign !== undefined)
    return unverified(
      `${file}: forgeId ${JSON.stringify(foreign.location.forgeId)} is not ${GITHUB}, the one forge a registry can be read on`,
    );
  const both = without.value.find(({ ownerId }) =>
    read.value.some(({ location }) => location.ownerId === ownerId),
  );
  return both === undefined
    ? ok({
        file,
        registries: read.value,
        ownersWithoutRegistry: without.value,
      })
    : unverified(
        `${file} names a registry of the owner ${both.ownerId} and also says it has none`,
      );
}
