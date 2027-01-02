// Scope: loads stored release snapshots and selects those active within the
// 8-week (56-day) compatibility window, keeping the baseline until the first
// release replaces it (ADR-0040).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import { isCalendarDate } from "../../../plugin/shared/time.ts";
import type { ContractSnapshot } from "./types.ts";

/** Eight weeks in whole calendar days (ADR-0040). */
export const COMPATIBILITY_WINDOW_DAYS = 56;

/** Parse a YYYY-MM-DD UTC calendar date, or return undefined when invalid. */
export function parsePlainDate(value: string): Temporal.PlainDate | undefined {
  return isCalendarDate(value)
    ? Temporal.PlainDate.from(value, { overflow: "reject" })
    : undefined;
}

/** Whole calendar days elapsed from `releasedAt` to `today`. */
function releaseAgeDays(
  releasedAt: string,
  today: Temporal.PlainDate,
): number | undefined {
  const date = parsePlainDate(releasedAt);
  if (date === undefined) return undefined;
  return today.since(date, { largestUnit: "day" }).days;
}

/**
 * Which stored snapshots apply on `today`:
 * - While no `"release"` snapshot exists, every `"baseline"` snapshot stays
 *   active regardless of age (until the first release replaces it).
 * - Once at least one `"release"` snapshot exists, baselines are replaced and
 *   every release snapshot at most 56 whole days old is active.
 */
export function activeSnapshots(
  snapshots: readonly ContractSnapshot[],
  today: Temporal.PlainDate,
): ContractSnapshot[] {
  const releases = snapshots.filter((s) => s.kind === "release");
  if (releases.length === 0) {
    return snapshots
      .filter((s) => s.kind === "baseline")
      .toSorted((a, b) => a.id.localeCompare(b.id, "en"));
  }
  return releases
    .filter((s) => {
      const age = releaseAgeDays(s.releasedAt, today);
      return age !== undefined && age <= COMPATIBILITY_WINDOW_DAYS;
    })
    .toSorted(
      (a, b) =>
        a.releasedAt.localeCompare(b.releasedAt, "en") ||
        a.id.localeCompare(b.id, "en"),
    );
}

export function validateSnapshot(
  raw: unknown,
  file: string,
): { snapshot?: ContractSnapshot; error?: string } {
  if (!isRecord(raw)) return { error: `${file}: snapshot must be an object` };
  if (raw.schemaVersion !== 1)
    return { error: `${file}: unsupported schemaVersion` };
  if (typeof raw.id !== "string" || raw.id.trim().length === 0)
    return { error: `${file}: missing non-empty string id` };
  if (raw.kind !== "baseline" && raw.kind !== "release")
    return { error: `${file}: kind must be "baseline" or "release"` };
  if (typeof raw.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(raw.commit))
    return { error: `${file}: commit must be a lowercase hex SHA` };
  if (
    typeof raw.releasedAt !== "string" ||
    parsePlainDate(raw.releasedAt) === undefined
  )
    return { error: `${file}: releasedAt must be a valid YYYY-MM-DD date` };
  if (!isRecord(raw.definitions) || !isRecord(raw.routes))
    return { error: `${file}: missing definitions or routes object` };
  if (
    !isRecord(raw.gates) ||
    !Array.isArray(raw.gates.capabilities) ||
    !Array.isArray(raw.gates.headers) ||
    !isRecord(raw.gates.versions)
  ) {
    return { error: `${file}: missing or invalid gates object` };
  }
  return { snapshot: raw as unknown as ContractSnapshot };
}

/** Read and validate all stored snapshots under `releasesDir`. */
export function loadSnapshots(releasesDir: string): {
  snapshots: ContractSnapshot[];
  errors: string[];
} {
  if (!existsSync(releasesDir)) {
    return {
      snapshots: [],
      errors: [`releases directory does not exist: ${releasesDir}`],
    };
  }
  const files = readdirSync(releasesDir)
    .filter((name) => name.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b, "en"));
  const snapshots: ContractSnapshot[] = [];
  const errors: string[] = [];
  const seenIds = new Set<string>();
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(releasesDir, file), "utf8"));
    } catch (error) {
      errors.push(
        `${file}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    const validated = validateSnapshot(parsed, file);
    if (validated.error !== undefined) {
      errors.push(validated.error);
      continue;
    }
    const snap = validated.snapshot as ContractSnapshot;
    if (seenIds.has(snap.id)) {
      errors.push(`${file}: duplicate snapshot id "${snap.id}"`);
      continue;
    }
    seenIds.add(snap.id);
    snapshots.push(snap);
  }
  if (snapshots.length === 0 && errors.length === 0) {
    errors.push(`no release or baseline snapshots found in ${releasesDir}`);
  }
  return { snapshots, errors };
}
