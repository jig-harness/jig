#!/usr/bin/env bun
// Scope: checks the current hub-machine wire contract against every active
// stored release copy inside the 8-week window (or the baseline copy until the
// first release replaces it).
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../../lib/cli.ts";
import { compareSnapshots, formatFinding } from "./compare.ts";
import { declarationKey, loadDeclarations } from "./declarations.ts";
import { extractCurrentSnapshot } from "./snapshot.ts";
import type { CompatibilityReport, CompatFinding } from "./types.ts";
import { activeSnapshots, loadSnapshots, parsePlainDate } from "./window.ts";

const USAGE =
  "usage: bun tools/design/hub-compat/check.ts [--root <dir>] [--compat-dir <dir>] [--date <YYYY-MM-DD>]";

export interface CheckOptions {
  readonly compatDir?: string;
  readonly today?: Temporal.PlainDate;
}

export function checkHubCompatibility(
  root: string,
  options: CheckOptions = {},
): CompatibilityReport {
  const today = options.today ?? Temporal.Now.plainDateISO("UTC");
  const compatDir =
    options.compatDir ?? join(root, "packages", "protocol", "compatibility");
  const releasesDir = join(compatDir, "releases");
  const declarationsFile = join(compatDir, "declared-additions.json");

  const current = extractCurrentSnapshot({
    id: "current",
    kind: "release",
    commit: "0".repeat(40),
    releasedAt: today.toString(),
  });

  const { snapshots, errors: snapshotErrors } = loadSnapshots(releasesDir);
  const { additions, errors: declarationErrors } = loadDeclarations(
    declarationsFile,
    current,
  );
  const active = activeSnapshots(snapshots, today);
  const activeIds = new Set(active.map((s) => s.id));
  const skippedReleases = snapshots
    .filter((s) => !activeIds.has(s.id))
    .map((s) => s.id);

  const findings: CompatFinding[] = [];
  const matchedDeclarations = new Set<string>();
  for (const snapshot of active) {
    findings.push(
      ...compareSnapshots(snapshot, current, additions, matchedDeclarations),
    );
  }

  const unusedErrors: string[] = [];
  if (snapshotErrors.length === 0) {
    additions.forEach((entry, index) => {
      if (!matchedDeclarations.has(declarationKey(entry))) {
        unusedErrors.push(
          `additions[${index}] (${entry.route}@v${entry.version} ${entry.message} ${entry.path}): matches no difference against any active release copy; remove it from declared-additions.json`,
        );
      }
    });
  }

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
  };
}

function main(): number {
  const { values } = strictOptions(
    {
      args: process.argv.slice(2),
      options: {
        root: { type: "string" },
        "compat-dir": { type: "string" },
        date: { type: "string" },
      },
    },
    USAGE,
  );
  const root = resolve(values.root ?? join(import.meta.dir, "..", "..", ".."));
  let today: Temporal.PlainDate | undefined;
  if (values.date !== undefined) {
    today = parsePlainDate(values.date);
    if (today === undefined) {
      console.error(`invalid --date "${values.date}": expected YYYY-MM-DD`);
      return 2;
    }
  }
  const report = checkHubCompatibility(root, {
    ...(values["compat-dir"]
      ? { compatDir: resolve(values["compat-dir"]) }
      : {}),
    ...(today !== undefined ? { today } : {}),
  });
  if (report.failures.length > 0) {
    for (const failure of report.failures) console.error(`FAIL: ${failure}`);
    console.error(
      `hub-protocol-compat: FAILED (${report.failures.length} failure(s) across [${report.comparedReleases.join(", ") || "none"}])`,
    );
    return 1;
  }
  console.log(
    `hub-protocol-compat: OK — compared against [${report.comparedReleases.join(", ") || "none"}]` +
      (report.skippedReleases.length > 0
        ? ` (skipped outside window: ${report.skippedReleases.join(", ")})`
        : ""),
  );
  return 0;
}

if (import.meta.main) cli(main);
