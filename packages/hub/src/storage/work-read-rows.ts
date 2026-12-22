import type { SQL } from "drizzle-orm/sql";

export type WorkReadRows = <Row>(query: SQL) => Iterable<Row>;

export function completeWorkRead<T>(read: Generator<void, T>): T;
export function completeWorkRead<T>(
  read: Generator<void, T> | undefined,
): T | undefined;
export function completeWorkRead<T>(
  read: Generator<void, T> | undefined,
): T | undefined {
  if (!read) return undefined;
  for (let next = read.next(); ; next = read.next())
    if (next.done) return next.value;
}

export async function sliceWorkRead<T>(
  read: Generator<void, T>,
  turn: () => Promise<void>,
): Promise<T> {
  try {
    for (let next = read.next(); ; next = read.next()) {
      if (next.done) return next.value;
      await turn();
    }
  } catch (error) {
    // Close the active statement iterator before its read transaction ends.
    read.throw(error);
    throw error;
  }
}
