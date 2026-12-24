import type { PriorityName } from "./facet-values.ts";

/** Linear's fixed GraphQL priority numbers. Zero means no priority. */
export const LINEAR_PRIORITIES = {
  urgent: 1,
  high: 2,
  medium: 3,
  low: 4,
} as const satisfies Record<PriorityName, number>;
