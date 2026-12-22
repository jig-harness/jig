// Scope: reads the parts of a GitHub answer that a merge depends on.
export type Json = Record<string, unknown>;

export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export const record = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};

/** A connection's nodes, or undefined unless it shows all of them. */
export function nodes(value: unknown): readonly unknown[] | undefined {
  const connection = record(value);
  return record(connection.pageInfo).hasNextPage === false &&
    Array.isArray(connection.nodes)
    ? connection.nodes
    : undefined;
}
