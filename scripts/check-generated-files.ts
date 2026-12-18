// Scope: Jig's own derived files, each declared once as a `generated:` entry
// of the area that owns it in the change-area catalog
// (.config/change-areas.yaml, module M3), run through M2's generic runner
// from the repository root: every declared check runs whatever the earlier
// ones did, and a stale output names its regenerate command. The runner
// also checks the declarations (each output a file declared once and
// matched by its area's paths, each source glob matching a repository
// file). Exit 1 when a check finds a stale output or a declaration does not
// hold, 2 when the catalog cannot be read, declares no generated file, or a
// check cannot start or decide.
import { posix } from "node:path";
import { cli } from "../lib/cli.ts";
import {
  type GeneratedEntry,
  main as runGeneratedChecks,
} from "../modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts";
import { matchesGlob } from "../plugin/skills/change-areas/scripts/lib/resolve.ts";
import { CATALOG } from "./change-areas.ts";

export interface GeneratedCheckOptions {
  /**
   * When set, run only the checks for generators whose `source` or `outputs`
   * match a changed file; declaration checks still run over the whole catalog.
   */
  changedFiles?: readonly string[] | undefined;
  /** Shared concurrency slot limiter (e.g. from scripts/gates-runner.ts). */
  withSlot?: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
  maxConcurrency?: number | undefined;
}

const normalizeOutput = (output: string): string =>
  posix.normalize(output.replaceAll("\\", "/"));

/**
 * Whether any changed file matches an entry's `source` globs or one of its
 * `outputs` paths. Outputs are literal paths, normalized as the inventory
 * declares them; only `source` is matched as globs.
 */
export function matchesChangedFiles(
  entry: Pick<GeneratedEntry, "source" | "outputs">,
  changedFiles: readonly string[],
): boolean {
  const outputs = new Set(entry.outputs.map(normalizeOutput));
  return changedFiles.some((file) => {
    const normalized = file.replaceAll("\\", "/");
    if (outputs.has(posix.normalize(normalized))) return true;
    return entry.source.some((glob) => matchesGlob(normalized, glob));
  });
}

export function checkGeneratedFiles(
  root = ".",
  options: GeneratedCheckOptions = {},
): Promise<number> {
  const filter =
    options.changedFiles === undefined
      ? undefined
      : (entry: GeneratedEntry) =>
          matchesChangedFiles(entry, options.changedFiles ?? []);
  return runGeneratedChecks([CATALOG], {
    cwd: root,
    filter,
    withSlot: options.withSlot,
    maxConcurrency: options.maxConcurrency,
  });
}

if (import.meta.main) cli(() => checkGeneratedFiles());
