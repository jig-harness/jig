/**
 * Which change areas a pull request's files belong to, and how many of its
 * changed lines are in the areas where a mistake costs most, read from the
 * repository's own change-area catalog.
 *
 * An area is high-risk when the catalog asks for a review of every change in
 * it: its `review.skills` names a skill, or it is marked `reviewRisk: high`.
 */
import { isRecord } from "../../shared/guards.ts";
import {
  areasOf,
  type ChangeAreaCatalog,
} from "../../skills/drive-pr/scripts/lib/change-areas-catalog.ts";
import type { ChangedFile } from "../../skills/drive-pr/scripts/lib/pull-diff.ts";
import type { LineArea } from "./line-evidence-contract.ts";

function highRisk(key: string, catalog: ChangeAreaCatalog): boolean {
  const { review, reviewRisk } = catalog.get(key)?.fields ?? {};
  const skills = isRecord(review) ? review.skills : undefined;
  return (
    reviewRisk === "high" ||
    (Array.isArray(skills) &&
      skills.some((skill) => typeof skill === "string" && skill !== ""))
  );
}

/** The areas `files` belong to, each once, in the catalog's order. */
export function areasTouched(
  files: readonly string[],
  catalog: ChangeAreaCatalog,
): LineArea[] {
  const touched = new Set(files.flatMap((file) => areasOf(file, catalog)));
  return [...catalog.keys()]
    .filter((key) => touched.has(key))
    .map((key) => ({ key, highRisk: highRisk(key, catalog) }));
}

/** The changed lines in files a high-risk area owns: a file counts once, however many such areas own it. */
export function highRiskLines(
  files: readonly ChangedFile[],
  catalog: ChangeAreaCatalog,
): number {
  return files
    .filter((file) =>
      areasOf(file.path, catalog).some((key) => highRisk(key, catalog)),
    )
    .reduce((sum, file) => sum + file.lines, 0);
}
