/// <reference path="./seed-assets.d.ts" />
/**
 * The seed lenses the `review` skill ships, held as text: the standalone
 * harness runs where the plugin's files are not on disk.
 */
import swallowedFailure from "../../../../../plugin/shared/review-lenses/lenses/jig.swallowed-failure.md" with {
  type: "text",
};
import { Defect } from "../../../../../plugin/shared/errors.ts";
import { type Lens, parseLens } from "./lens-file.ts";

/** Each seed lens by its file's path in the plugin. */
const SEEDS: Readonly<Record<string, string>> = {
  "shared/review-lenses/lenses/jig.swallowed-failure.md": swallowedFailure,
};

/** Every seed lens, in name order. */
export const seedLenses = (): Lens[] =>
  Object.entries(SEEDS).map(([file, text]) => parseLens(text, file, "seed"));

/** The text of the seed lens `file` names. */
export function seedLensText(file: string): string {
  const text = SEEDS[file];
  if (text === undefined) throw new Defect(`no seed lens is ${file}`);
  return text;
}
