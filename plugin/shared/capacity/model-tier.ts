/**
 * The M0 tier of a model a transcript names, from Jig's model families
 * (`model-families.ts`): the family whose model id it is, else the family
 * whose alias is one of its words (`claude-sonnet-5-5-20261001` is a
 * Sonnet). A model outside every family has no tier.
 */
import { harnesses } from "../agent-harness/index.ts";
import { familiesOf, type M0Tier } from "../model-families.ts";

/** `model`'s tier, or `null` for a model outside Jig's families. */
export function modelTier(model: string): M0Tier | null {
  const families = harnesses().flatMap(
    (h) => familiesOf(h.runtime)?.families ?? [],
  );
  const exact = families.find(
    (f) => f.model === model || f.legacyModels?.includes(model),
  );
  if (exact !== undefined) return exact.tier;
  const words = new Set(model.toLowerCase().split(/[-_.:/+]+/));
  return families.find((f) => words.has(f.alias))?.tier ?? null;
}
