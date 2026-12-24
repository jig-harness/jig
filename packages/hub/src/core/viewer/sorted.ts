// Scope: one order for the lists of an access, by code unit and without repeats.
export const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export const uniqueSorted = <T extends string>(values: readonly T[]): T[] =>
  [...new Set(values)].sort(compareStrings);
