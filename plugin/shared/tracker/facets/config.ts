/**
 * Where each facet is kept: `issue_tracker.facets`; the pure parser and
 * resolver live in `resolve.ts`, and this module adds the taxonomy file read
 * that needs the filesystem.
 */

import { existsSync } from "node:fs";
import { taxonomyAt } from "../../taxonomy/config.ts";
import { lintTaxonomyFile } from "../../taxonomy/taxonomy.ts";
import type { TaxonomyValues } from "./resolve.ts";

export * from "./resolve.ts";

/**
 * The type and size values of the taxonomy `setting` names from `root`:
 * `null` when the file does not exist, a problem when it fails its lint.
 */
export function readTaxonomyValues(
  root: string,
  setting: string,
): TaxonomyValues | { path: string; problem: string } | null {
  const path = taxonomyAt(root, setting);
  if (!existsSync(path)) return null;
  const lint = lintTaxonomyFile(path);
  if (lint.taxonomy === null)
    return {
      path,
      problem: `the label taxonomy ${setting} fails its lint (${lint.problems[0] ?? "unreadable"}), so the type and size values are unknown`,
    };
  const size = lint.taxonomy.groups.find((g) => g.id === "size");
  return {
    path,
    types: lint.taxonomy.types,
    sizes: size === undefined ? null : size.labels,
  };
}
