import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import {
  type Lens,
  LensConfigError,
  readLensDir,
  SEED_PREFIX,
} from "./lens-file.ts";
import {
  type LensConfig,
  parseLensConfig,
  requireKnownIds,
} from "./lens-selection.ts";
import { seedLenses } from "./seed-lenses.ts";

/** The seed lenses in a plugin's directory. */
export function seedLensDir(plugin: string): string {
  const shipped = join(plugin, "shared", "review-lenses", "lenses");
  return existsSync(shipped)
    ? shipped
    : join(plugin, "skills", "review", "lenses");
}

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

export function allLenses(
  root: string,
  config: LensConfig,
  seeds?: string | null,
): Lens[] {
  const lenses = [
    ...(seeds === undefined
      ? seedLenses()
      : seeds === null
        ? []
        : readLensDir(seeds, "seed")),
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
 * entry, an unreadable lens file, or an id that names no lens. A program that
 * is not in the plugin says where the seed lenses are; with `null` it does not
 * know, and the ids that name a seed lens are returned unchecked.
 */
export function checkLensConfig(
  root: string,
  review: unknown,
  seeds?: string | null,
): string[] {
  const config = parseLensConfig(isRecord(review) ? review.lenses : undefined);
  const unchecked = [...config.off, ...Object.keys(config.triggers)].filter(
    (id) => seeds === null && id.startsWith(SEED_PREFIX),
  );
  const named = (id: string): boolean => !unchecked.includes(id);
  requireKnownIds(
    allLenses(root, config, seeds),
    {
      ...config,
      off: config.off.filter(named),
      triggers: Object.fromEntries(
        Object.entries(config.triggers).filter(([id]) => named(id)),
      ),
    },
    [],
  );
  return unchecked;
}
