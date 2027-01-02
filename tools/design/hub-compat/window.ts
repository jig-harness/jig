// Scope: loads stored release snapshots and selects those active within the
// 8-week (56-day) compatibility window, keeping the baseline until the first
// published release replaces it (ADR-0040).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import { isCalendarDate } from "../../../plugin/shared/time.ts";
import type { ContractSnapshot } from "./types.ts";

/** Eight weeks in whole calendar days (ADR-0040). */
export const COMPATIBILITY_WINDOW_DAYS = 56;

const LITERAL_KEYS = new Set(["const", "enum", "default", "examples"]);

/** Parse a YYYY-MM-DD UTC calendar date, or return undefined when invalid. */
export function parsePlainDate(value: string): Temporal.PlainDate | undefined {
  return isCalendarDate(value)
    ? Temporal.PlainDate.from(value, { overflow: "reject" })
    : undefined;
}

/** Whole calendar days elapsed from `releasedAt` to `today`. */
export function releaseAgeDays(
  releasedAt: string,
  today: Temporal.PlainDate,
): number | undefined {
  const date = parsePlainDate(releasedAt);
  if (date === undefined) return undefined;
  return today.since(date, { largestUnit: "day" }).days;
}

/** True when `snapshots` is non-empty and every snapshot is dated after `today`. */
export function hasOnlyFutureSnapshots(
  snapshots: readonly ContractSnapshot[],
  today: Temporal.PlainDate,
): boolean {
  if (snapshots.length === 0) return false;
  return snapshots.every((s) => {
    const age = releaseAgeDays(s.releasedAt, today);
    return age !== undefined && age < 0;
  });
}

/**
 * Which stored snapshots apply on `today`:
 * - Future-dated snapshots (`releasedAt > today`) are excluded before deciding
 *   whether the baseline has been superseded.
 * - While no published (`age >= 0`) `"release"` snapshot exists, every
 *   published `"baseline"` snapshot stays active regardless of age.
 * - Once at least one published `"release"` snapshot exists, baselines are
 *   replaced and every published release snapshot at most 56 whole days old is
 *   active.
 */
export function activeSnapshots(
  snapshots: readonly ContractSnapshot[],
  today: Temporal.PlainDate,
): ContractSnapshot[] {
  const publishedReleases = snapshots.filter((s) => {
    if (s.kind !== "release") return false;
    const age = releaseAgeDays(s.releasedAt, today);
    return age !== undefined && age >= 0;
  });
  if (publishedReleases.length === 0) {
    return snapshots
      .filter((s) => {
        if (s.kind !== "baseline") return false;
        const age = releaseAgeDays(s.releasedAt, today);
        return age !== undefined && age >= 0;
      })
      .toSorted((a, b) => a.id.localeCompare(b.id, "en"));
  }
  return publishedReleases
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

function validateSnapshotMeta(
  raw: Record<string, unknown>,
  file: string,
): string | undefined {
  if (raw.schemaVersion !== 1) return `${file}: unsupported schemaVersion`;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0)
    return `${file}: missing non-empty string id`;
  if (raw.kind !== "baseline" && raw.kind !== "release")
    return `${file}: kind must be "baseline" or "release"`;
  if (typeof raw.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(raw.commit))
    return `${file}: commit must be a lowercase hex SHA`;
  if (
    typeof raw.releasedAt !== "string" ||
    parsePlainDate(raw.releasedAt) === undefined
  ) {
    return `${file}: releasedAt must be a valid YYYY-MM-DD date`;
  }
  return undefined;
}

function collectRefs(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out);
    return;
  }
  if (!isRecord(node)) return;
  if (typeof node.$ref === "string") out.add(node.$ref);
  for (const [key, child] of Object.entries(node)) {
    if (!LITERAL_KEYS.has(key)) collectRefs(child, out);
  }
}

function validateRouteEntry(
  routeKey: string,
  entry: unknown,
  file: string,
): string | undefined {
  if (!isRecord(entry)) return `${file}: route "${routeKey}" must be an object`;
  if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
    return `${file}: route "${routeKey}" missing non-empty name`;
  }
  if (
    typeof entry.version !== "number" ||
    !Number.isInteger(entry.version) ||
    entry.version < 1
  ) {
    return `${file}: route "${routeKey}" missing positive integer version`;
  }
  if (!Array.isArray(entry.endpoints) || entry.endpoints.length === 0) {
    return `${file}: route "${routeKey}" must have at least one endpoint`;
  }
  if (!Array.isArray(entry.replies) || !Array.isArray(entry.deliveries)) {
    return `${file}: route "${routeKey}" missing replies or deliveries array`;
  }
  return undefined;
}

function validateRoutesAndRefs(
  routes: Record<string, unknown>,
  definitions: Record<string, unknown>,
  file: string,
): string | undefined {
  const routeEntries = Object.entries(routes);
  if (routeEntries.length === 0) return `${file}: routes must not be empty`;
  const refs = new Set<string>();
  for (const [key, entry] of routeEntries) {
    const err = validateRouteEntry(key, entry, file);
    if (err !== undefined) return err;
    collectRefs(entry, refs);
  }
  collectRefs(definitions, refs);
  for (const ref of refs) {
    if (!Object.hasOwn(definitions, ref)) {
      return `${file}: unresolved $ref "${ref}" in definitions`;
    }
  }
  return undefined;
}

function validateSnapshotBody(
  raw: Record<string, unknown>,
  file: string,
): string | undefined {
  if (!isRecord(raw.definitions) || !isRecord(raw.routes))
    return `${file}: missing definitions or routes object`;
  if (
    !isRecord(raw.gates) ||
    !Array.isArray(raw.gates.capabilities) ||
    !Array.isArray(raw.gates.headers) ||
    !isRecord(raw.gates.versions)
  ) {
    return `${file}: missing or invalid gates object`;
  }
  return validateRoutesAndRefs(raw.routes, raw.definitions, file);
}

export function validateSnapshot(
  raw: unknown,
  file: string,
): { snapshot?: ContractSnapshot; error?: string } {
  if (!isRecord(raw)) return { error: `${file}: snapshot must be an object` };
  const err =
    validateSnapshotMeta(raw, file) ?? validateSnapshotBody(raw, file);
  return err !== undefined
    ? { error: err }
    : { snapshot: raw as unknown as ContractSnapshot };
}

function readSnapshotFile(
  releasesDir: string,
  file: string,
): { snapshot?: ContractSnapshot; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(releasesDir, file), "utf8"));
  } catch (error) {
    return {
      error: `${file}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return validateSnapshot(parsed, file);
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
    const { snapshot, error } = readSnapshotFile(releasesDir, file);
    if (error !== undefined || snapshot === undefined) {
      if (error !== undefined) errors.push(error);
      continue;
    }
    if (seenIds.has(snapshot.id)) {
      errors.push(`${file}: duplicate snapshot id "${snapshot.id}"`);
      continue;
    }
    seenIds.add(snapshot.id);
    snapshots.push(snapshot);
  }
  if (snapshots.length === 0 && errors.length === 0) {
    errors.push(`no release or baseline snapshots found in ${releasesDir}`);
  }
  return { snapshots, errors };
}
