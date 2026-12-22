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

export const sha = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

/** The text of the `file` that a commit shows, without one when the commit has
 * no such file, or undefined unless GitHub shows all of it. */
export function fileOf(commit: Json): { readonly text?: string } | undefined {
  if (commit.file === null) return {};
  const blob = record(record(commit.file).object);
  return sha(blob.oid) &&
    blob.__typename === "Blob" &&
    blob.isTruncated === false &&
    typeof blob.text === "string" &&
    blob.text.length <= 256_000
    ? { text: blob.text }
    : undefined;
}
