/**
 * The machine file's `records` section: where the records another host
 * reads are shared (`shared`: `forge`, or `hub` in front of the forge), and
 * the repositories whose pickups this host coordinates with other hosts
 * through hub claims on their work keys (`pickup_claims`), opt-in because a
 * repository one host dispatches needs none.
 *
 * ```yaml
 * records:
 *   shared: hub                    # needs the machine file's `hub` enrollment
 *   pickup_claims: [owner/name]    # only with `shared: hub`
 * ```
 */
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import {
  isSharedMedium,
  SHARED_MEDIA,
  type SharedMedium,
} from "../../shared/records/shared.ts";
import { type Checked, invalid, only } from "./machine-values.ts";

const RECORDS_KEYS = ["shared", "pickup_claims"];

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** What the `records` section sets. */
export interface RecordsSettings {
  sharedRecords: SharedMedium;
  /** Repositories (`owner/name`, lower case) whose pickups claim their work key through the hub first. */
  pickupClaims: string[];
}

/**
 * The `records` section, `forge` and no pickup claims where the file names
 * none; a medium this version does not know, the hub without the machine
 * file's hub enrollment (`enrolled`), or pickup claims without the hub in
 * front, is refused.
 */
export function recordsSettings(
  value: unknown,
  enrolled: boolean,
): Checked<RecordsSettings> {
  if (value === undefined || value === null)
    return ok({ sharedRecords: "forge", pickupClaims: [] });
  if (!isMapping(value)) return invalid("records must be a mapping");
  const known = only(value, RECORDS_KEYS, "records");
  if (!known.ok) return known;
  const shared = value.shared ?? "forge";
  if (!isSharedMedium(shared))
    return invalid(
      `records.shared must be one of ${SHARED_MEDIA.join(", ")}: ${String(shared)}`,
    );
  if (shared === "hub" && !enrolled)
    return invalid("records.shared: hub needs the hub enrollment (hub)");
  const raw = value.pickup_claims ?? [];
  if (
    !Array.isArray(raw) ||
    !raw.every((repo) => typeof repo === "string" && SLUG.test(repo))
  )
    return invalid(
      "records.pickup_claims must be a list of repositories as owner/name",
    );
  if (raw.length > 0 && shared !== "hub")
    return invalid("records.pickup_claims needs records.shared: hub");
  const pickupClaims = [
    ...new Set((raw as string[]).map((repo) => repo.toLowerCase())),
  ];
  return ok({ sharedRecords: shared, pickupClaims });
}
