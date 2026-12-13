/**
 * Deduplicated CLI serialization and backward-compatible readers for
 * `summary-findings.ts` reports:
 *
 * - `compactSummaryReport` emits each finding once in `findings[]`, lists only
 *   fingerprints (`string[]`) in `unaddressed[]`, and strips ignored backlog
 *   `comment` prose from `ignoredBacklog[]`.
 * - `rebuildSummaryUnaddressed` and `parseSummaryReportLite` accept both the
 *   deduplicated fingerprint-list form and the legacy object-list form while
 *   failing closed on any unknown or malformed entry.
 */
import { swallow } from "../../../../shared/errors.ts";
import type { BacklogEntry } from "./backlog.ts";
import type { SummaryReport } from "../summary-findings.ts";

export type CompactIgnoredBacklogEntry = Omit<BacklogEntry, "comment">;

export interface CompactSummaryReport {
  pr: number;
  stickyCommentId: number | null;
  declaredUnanchored: number;
  total: number;
  findings: SummaryReport["findings"];
  unaddressed: string[];
  ignoredBacklog: CompactIgnoredBacklogEntry[];
  notBlockingBacklog: string[];
}

export function separateProbeArgs(rawArgv: string[]) {
  const stripIdx = new Set<number>();
  const flagValue = (flag: string): string | undefined => {
    const index = rawArgv.indexOf(flag);
    if (index === -1) return undefined;
    stripIdx.add(index);
    stripIdx.add(index + 1);
    return rawArgv[index + 1];
  };
  const checkFingerprintsArg = flagValue("--check-addressed");
  const durableFingerprintsArg = flagValue("--check-durable-addressed");
  const markerShaArg = flagValue("--marker-sha");
  const argv = rawArgv.filter((_, i) => !stripIdx.has(i));
  return { argv, checkFingerprintsArg, durableFingerprintsArg, markerShaArg };
}

export function compactSummaryReport(
  report: SummaryReport,
): CompactSummaryReport {
  return {
    pr: report.pr,
    stickyCommentId: report.stickyCommentId,
    declaredUnanchored: report.declaredUnanchored,
    total: report.total,
    findings: report.findings,
    unaddressed: report.unaddressed.map((f) => f.fingerprint),
    ignoredBacklog: report.ignoredBacklog.map(
      ({ comment: _comment, ...rest }) => rest,
    ),
    notBlockingBacklog: report.notBlockingBacklog,
  };
}

export function rebuildSummaryUnaddressed(
  rawUnaddressed: unknown,
  byFingerprint: ReadonlyMap<string, unknown>,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (rawUnaddressed === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(rawUnaddressed)) {
    return {
      ok: false,
      error:
        "self-inflicted: --summary-report stdin has a non-array `unaddressed`",
    };
  }
  const rebuilt: unknown[] = [];
  for (const u of rawUnaddressed) {
    if (typeof u === "string") {
      if (!byFingerprint.has(u)) {
        return {
          ok: false,
          error: `self-inflicted: --summary-report unaddressed entry ${u} is not in findings`,
        };
      }
      rebuilt.push(u);
      continue;
    }
    const fp =
      typeof u === "object" && u !== null
        ? (u as { fingerprint?: unknown }).fingerprint
        : undefined;
    if (typeof fp !== "string") {
      return {
        ok: false,
        error: `self-inflicted: --summary-report unaddressed entry has no usable fingerprint (${JSON.stringify(fp)})`,
      };
    }
    const match = byFingerprint.get(fp);
    if (match === undefined) {
      return {
        ok: false,
        error: `self-inflicted: --summary-report unaddressed entry ${fp} is not in findings`,
      };
    }
    rebuilt.push(match);
  }
  return { ok: true, value: rebuilt };
}

export interface ParsedSummaryLite {
  total: number;
  unaddressed: Array<{ fingerprint: string; path: string }>;
}

function findingPathIndex(
  findings: unknown,
): Map<string, { fingerprint: string; path: string }> {
  const byFp = new Map<string, { fingerprint: string; path: string }>();
  if (!Array.isArray(findings)) return byFp;
  for (const f of findings) {
    const rec = f as { fingerprint?: unknown; path?: unknown } | null;
    if (typeof rec?.fingerprint === "string" && typeof rec?.path === "string")
      byFp.set(rec.fingerprint, {
        fingerprint: rec.fingerprint,
        path: rec.path,
      });
  }
  return byFp;
}

function parseUnaddressedItem(
  entry: unknown,
  byFp: ReadonlyMap<string, { fingerprint: string; path: string }>,
): { fingerprint: string; path: string } | null {
  if (typeof entry === "string") return byFp.get(entry) ?? null;
  const rec = entry as { fingerprint?: unknown; path?: unknown } | null;
  return typeof rec?.fingerprint === "string" && typeof rec?.path === "string"
    ? { fingerprint: rec.fingerprint, path: rec.path }
    : null;
}

export function parseSummaryReportLite(raw: string): ParsedSummaryLite | null {
  try {
    const parsed = JSON.parse(raw) as {
      total?: unknown;
      findings?: unknown;
      unaddressed?: unknown;
    };
    if (typeof parsed.total !== "number" || !Array.isArray(parsed.unaddressed))
      return null;
    const byFp = findingPathIndex(parsed.findings);
    const unaddressed: Array<{ fingerprint: string; path: string }> = [];
    for (const entry of parsed.unaddressed) {
      const item = parseUnaddressedItem(entry, byFp);
      if (item === null) return null;
      unaddressed.push(item);
    }
    return { total: parsed.total, unaddressed };
  } catch (error) {
    swallow(error, "unparsable summary-findings JSON is reported as null");
    return null;
  }
}
