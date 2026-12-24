import { isMapping } from "../config-layers.ts";

export type ReviewSizeBounds = { maxLines: number; maxFiles: number };

const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Validate a present `dispatch.review_size` setting. */
export function reviewSizeBounds(value: unknown): ReviewSizeBounds | undefined {
  if (
    !isMapping(value) ||
    Object.keys(value).length !== 2 ||
    !positiveInteger(value.max_lines) ||
    !positiveInteger(value.max_files)
  )
    return undefined;
  return { maxLines: value.max_lines, maxFiles: value.max_files };
}
