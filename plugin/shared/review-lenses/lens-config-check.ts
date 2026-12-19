import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRecord } from "../guards.ts";
import { type Lens, LensConfigError, readLensDir } from "./lens-file.ts";
import {
  type LensConfig,
  parseLensConfig,
  requireKnownIds,
} from "./lens-selection.ts";

/** The seed lenses the plugin ships. */
const SEED_DIR = join(import.meta.dir, "../../skills/review/lenses");
function escapes(part: string): boolean {
  return part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part);
}

/** The lens directory, which must stay inside the base snapshot. */
function lensDir(root: string, dir: string): string {
  const absolute = resolve(root, dir);
  // A directory that does not exist yet is resolved from its nearest
  // existing ancestor, so a link above it is followed like any other.
  let existing = absolute;
  while (!existsSync(existing)) existing = dirname(existing);
  const real = resolve(realpathSync(existing), relative(existing, absolute));
  if (isAbsolute(dir) || escapes(relative(realpathSync(root), real)))
    throw new LensConfigError(
      `review.lenses.dir must stay inside the repository: ${dir}`,
    );
  return absolute;
}

export function allLenses(root: string, config: LensConfig): Lens[] {
  const lenses = [
    ...readLensDir(SEED_DIR, "seed"),
    ...(config.dir === null
      ? []
      : readLensDir(lensDir(root, config.dir), "repository", root)),
  ];
  const seen = new Set<string>();
  for (const lens of lenses) {
    if (seen.has(lens.id))
      throw new LensConfigError(`two lens files carry the id ${lens.id}`);
    seen.add(lens.id);
  }
  return lenses;
}

/**
 * Refuse a `review.lenses` section that review would stop on: a malformed
 * entry, an unreadable lens file, or an id that names no lens.
 */
export function checkLensConfig(root: string, review: unknown): void {
  const config = parseLensConfig(isRecord(review) ? review.lenses : undefined);
  requireKnownIds(allLenses(root, config), config, []);
}
