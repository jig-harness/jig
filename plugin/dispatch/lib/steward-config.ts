import { isMapping } from "../../shared/config-layers.ts";
import { duration } from "../../shared/duration.ts";
import { ok } from "../../shared/outcome.ts";
import {
  type Checked,
  flag,
  invalid,
  only,
} from "../../shared/machine-file/values.ts";
import {
  STEWARD_RECORD_KINDS,
  type StewardKindName,
} from "../../shared/records/steward-record-values.ts";

export interface StewardSettings {
  enabled: boolean;
  remit?: StewardKindName[];
}

/**
 * The steward's settings. `every` is still accepted, as a duration, so a
 * file that sets it keeps reading; the judgment backlog starts a pass, and
 * no cadence is waited on.
 */
export function stewardSettings(value: unknown): Checked<StewardSettings> {
  if (value === undefined || value === null) return ok({ enabled: false });
  if (!isMapping(value)) return invalid("steward must be a mapping");
  const known = only(value, ["enabled", "every", "remit"], "steward");
  if (!known.ok) return known;
  const enabled = flag(value.enabled, "steward.enabled", false);
  if (!enabled.ok) return enabled;
  if (value.every !== undefined && value.every !== null) {
    const every = duration(value.every, "steward.every");
    if (!every.ok) return every;
  }
  const remit = value.remit;
  if (remit === undefined) return ok({ enabled: enabled.value });
  if (
    !Array.isArray(remit) ||
    remit.some(
      (kind) =>
        typeof kind !== "string" || !Object.hasOwn(STEWARD_RECORD_KINDS, kind),
    ) ||
    new Set(remit).size !== remit.length
  )
    return invalid("steward.remit must list distinct steward record kinds");
  return ok({ enabled: enabled.value, remit: remit as StewardKindName[] });
}
