#!/usr/bin/env bun
// Scope: checks the current hub-machine wire contract against every active
// stored release copy inside the 8-week window (or the baseline copy until the
// first published release replaces it).
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../../lib/cli.ts";
import { verifyAgainstProtectedBase } from "./base-guard.ts";
import { compareSnapshots, formatFinding } from "./compare.ts";
import { declarationKey, loadDeclarations } from "./declarations.ts";
import { extractCurrentSnapshot, type SnapshotMeta } from "./snapshot.ts";
import type {
  CompatibilityReport,
  CompatFinding,
  ContractSnapshot,
  DeclaredAddition,
} from "./types.ts";
import {
  activeSnapshots,
  hasOnlyFutureSnapshots,
  loadSnapshots,
  parsePlainDate,
} from "./window.ts";
import {
  CHECKOUT_ROOT,
  extractSnapshotFromWorktree,
  sameCheckoutRoot,
} from "./worktree-extract.ts";

const USAGE =
  "usage: bun tools/design/hub-compat/check.ts [--root <dir>] [--compat-dir <dir>] [--date <YYYY-MM-DD>] [--base <rev>]";

export interface CheckOptions {
  readonly compatDir?: string;
  readonly today?: Temporal.PlainDate;
  readonly baseRef?: string;
  readonly env?: Record<string, string | undefined>;
}

function classifyUnusedDeclarations(
  additions: readonly DeclaredAddition[],
  matchedActive: ReadonlySet<string>,
  inactiveSnapshots: readonly ContractSnapshot[],
  current: ContractSnapshot,
): { unusedErrors: string[]; notes: string[] } {
  const unmatched = additions
    .map((entry, index) => ({ entry, index, key: declarationKey(entry) }))
    .filter(({ key }) => !matchedActive.has(key));
  if (unmatched.length === 0) return { unusedErrors: [], notes: [] };

  const matchedHistorical = new Set<string>();
  for (const snapshot of inactiveSnapshots) {
    compareSnapshots(snapshot, current, additions, matchedHistorical);
  }
  const unusedErrors: string[] = [];
  const notes: string[] = [];
  for (const { entry, index, key } of unmatched) {
    const label = `additions[${index}] (${entry.route}@v${entry.version} ${entry.message} ${entry.path})`;
    if (matchedHistorical.has(key)) {
      notes.push(
        `${label}: no active release copy needs this declaration anymore (still matched by an inactive stored copy); remove it once that copy is pruned`,
      );
    } else {
      unusedErrors.push(
        `${label}: matches no difference against any stored release copy; remove it from declared-additions.json`,
      );
    }
  }
  return { unusedErrors, notes };
}

function extractSnapshotForRoot(
  resolvedRoot: string,
  meta: SnapshotMeta,
): ContractSnapshot {
  if (sameCheckoutRoot(resolvedRoot, CHECKOUT_ROOT)) {
    return extractCurrentSnapshot(meta, resolvedRoot);
  }
  return extractSnapshotFromWorktree(
    CHECKOUT_ROOT,
    resolvedRoot,
    `root ${resolvedRoot}`,
    meta,
  );
}

function mergeEnforcedSnapshots(
  enforcedBase: readonly ContractSnapshot[],
  candidateActive: readonly ContractSnapshot[],
): ContractSnapshot[] {
  const byId = new Map<string, ContractSnapshot>();
  for (const snap of enforcedBase) byId.set(snap.id, snap);
  for (const snap of candidateActive) {
    if (!byId.has(snap.id)) byId.set(snap.id, snap);
  }
  return [...byId.values()];
}

export function checkHubCompatibility(
  root: string,
  options: CheckOptions = {},
): CompatibilityReport {
  const resolvedRoot = resolve(root);
  const today = options.today ?? Temporal.Now.plainDateISO("UTC");
  const compatDir =
    options.compatDir ??
    join(resolvedRoot, "packages", "protocol", "compatibility");
  const releasesDir = join(compatDir, "releases");
  const declarationsFile = join(compatDir, "declared-additions.json");

  const { snapshots, errors: loadedSnapshotErrors } =
    loadSnapshots(releasesDir);
  if (
    snapshots.length === 0 &&
    loadedSnapshotErrors.length > 0 &&
    !sameCheckoutRoot(resolvedRoot, CHECKOUT_ROOT) &&
    !existsSync(join(resolvedRoot, "packages", "protocol", "src"))
  ) {
    return {
      comparedReleases: [],
      skippedReleases: [],
      declarationErrors: [],
      snapshotErrors: loadedSnapshotErrors,
      findings: [],
      failures: loadedSnapshotErrors.map((e) => `snapshot: ${e}`),
      notes: [],
    };
  }

  const current = extractSnapshotForRoot(resolvedRoot, {
    id: "current",
    kind: "release",
    commit: "0".repeat(40),
    releasedAt: today.toString(),
  });

  const { additions, errors: declarationErrors } = loadDeclarations(
    declarationsFile,
    current,
  );
  const candidateActive = activeSnapshots(snapshots, today);
  const snapshotErrors = [...loadedSnapshotErrors];
  if (
    candidateActive.length === 0 &&
    hasOnlyFutureSnapshots(snapshots, today)
  ) {
    snapshotErrors.push(
      `only future-dated snapshots exist for ${today.toString()}; no active baseline or published release to compare against`,
    );
  }

  const checkBase =
    options.compatDir === undefined || options.baseRef !== undefined;
  const baseGuard = checkBase
    ? verifyAgainstProtectedBase(resolvedRoot, snapshots, today, {
        ...(options.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
      })
    : { enforcedSnapshots: [], errors: [] };
  snapshotErrors.push(...baseGuard.errors);

  const active = mergeEnforcedSnapshots(
    baseGuard.enforcedSnapshots,
    candidateActive,
  );
  const activeIds = new Set(active.map((s) => s.id));
  const inactiveSnapshots = snapshots.filter((s) => !activeIds.has(s.id));
  const skippedReleases = inactiveSnapshots.map((s) => s.id);

  const findings: CompatFinding[] = [];
  const matchedActive = new Set<string>();
  for (const snapshot of active) {
    findings.push(
      ...compareSnapshots(snapshot, current, additions, matchedActive),
    );
  }

  const { unusedErrors, notes } =
    snapshotErrors.length === 0
      ? classifyUnusedDeclarations(
          additions,
          matchedActive,
          inactiveSnapshots,
          current,
        )
      : { unusedErrors: [], notes: [] };

  const allDeclarationErrors = [...declarationErrors, ...unusedErrors];
  const failures = [
    ...snapshotErrors.map((e) => `snapshot: ${e}`),
    ...allDeclarationErrors.map((e) => `declaration: ${e}`),
    ...findings.map(formatFinding),
  ];

  return {
    comparedReleases: active.map((s) => s.id),
    skippedReleases,
    declarationErrors: allDeclarationErrors,
    snapshotErrors,
    findings,
    failures,
    notes,
  };
}

function parseDateOption(
  raw: string | undefined,
): { ok: true; date?: Temporal.PlainDate } | { ok: false } {
  if (raw === undefined) return { ok: true };
  const date = parsePlainDate(raw);
  if (date === undefined) {
    console.error(`invalid --date "${raw}": expected YYYY-MM-DD`);
    return { ok: false };
  }
  return { ok: true, date };
}

function reportCheckResult(report: CompatibilityReport): number {
  const releases = report.comparedReleases.join(", ") || "none";
  if (report.failures.length > 0) {
    for (const failure of report.failures) console.error(`FAIL: ${failure}`);
    console.error(
      `hub-protocol-compat: FAILED (${report.failures.length} failure(s) across [${releases}])`,
    );
    return 1;
  }
  for (const note of report.notes) console.log(`NOTE: ${note}`);
  const skipped =
    report.skippedReleases.length > 0
      ? ` (skipped outside window: ${report.skippedReleases.join(", ")})`
      : "";
  console.log(
    `hub-protocol-compat: OK — compared against [${releases}]${skipped}`,
  );
  return 0;
}

function main(): number {
  const { values } = strictOptions(
    {
      args: process.argv.slice(2),
      options: {
        root: { type: "string" },
        "compat-dir": { type: "string" },
        date: { type: "string" },
        base: { type: "string" },
      },
    },
    USAGE,
  );
  const parsedDate = parseDateOption(values.date);
  if (!parsedDate.ok) return 2;
  const root = resolve(values.root ?? CHECKOUT_ROOT);
  const options: CheckOptions = {
    ...(values["compat-dir"]
      ? { compatDir: resolve(values["compat-dir"]) }
      : {}),
    ...(parsedDate.date !== undefined ? { today: parsedDate.date } : {}),
    ...(values.base !== undefined ? { baseRef: values.base } : {}),
  };
  return reportCheckResult(checkHubCompatibility(root, options));
}

if (import.meta.main) cli(main);
