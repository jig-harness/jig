// Scope: the registries this machine's operator names. A hub may keep an
// owner's registry at a place neither the naming convention nor a forge
// property shows, so finding none there proves nothing until the operator has
// said which other registries exist, if any. That statement is one file beside
// the installation record, trusted under the same rules, and never read from a
// checkout.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ConfiguredRegistry,
  parseRegistryConfiguration,
} from "@jig/hub/source-bindings";
import type { Place } from "../installed.ts";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import { parseJson } from "../shape.ts";
import { readTrusted } from "../trusted-file.ts";
import { GITHUB } from "./github.ts";

const REGISTRIES_FILE = "registries.json";

const unverified = (problem: string): Refusal =>
  refuse("authority-unverified", problem);

/** Every registry the operator names, possibly none; a file that is missing or not readable as one refuses. */
export function operatorRegistries(
  place: Place,
): Outcome<readonly ConfiguredRegistry[]> {
  const file = join(dirname(place.recordPath), REGISTRIES_FILE);
  if (!existsSync(file))
    return unverified(
      `${file} does not exist, so nothing says which registries a hub may keep outside an owner's .jig-hub-authority; write {"registries":[]} to it when there are none`,
    );
  const bytes = readTrusted(file, "the registry configuration", place.caller);
  if (!bytes.ok) return unverified(bytes.reason);
  const json = parseJson(
    bytes.value.toString("utf8"),
    (value) => ({ ok: true, value }),
    "configuration",
  );
  if (!json.ok) return unverified(`${file} is not JSON`);
  const read = parseRegistryConfiguration(json.value);
  if (!read.ok) return unverified(`${file}: ${read.problem}`);
  const foreign = read.value.find(
    ({ location }) => location.forgeId !== GITHUB,
  );
  return foreign === undefined
    ? ok(read.value)
    : unverified(
        `${file}: forgeId ${JSON.stringify(foreign.location.forgeId)} is not ${GITHUB}, the one forge a registry can be read on`,
      );
}
