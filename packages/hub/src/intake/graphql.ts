// Scope: read the parts every GraphQL answer shares: its errors, the list
// members that fit, and whether a list is whole.
import { object } from "../server/wire.ts";
import type { SourceAnswer } from "./read.ts";
import type { Json } from "./values.ts";

/** One GraphQL error: where it happened, and whether it says "no such thing". */
export interface AnswerError {
  readonly path: readonly unknown[];
  readonly notFound: boolean;
  readonly type: string | null;
}

export function answerErrors(answer: SourceAnswer): readonly AnswerError[] {
  if (answer.errors === undefined) return [];
  // Errors that are no list still say the answer is not whole.
  const errors = Array.isArray(answer.errors) ? answer.errors : [undefined];
  return errors.map((error) => {
    const detail = object(error);
    const code = detail?.type ?? object(detail?.extensions)?.code;
    return {
      path: Array.isArray(detail?.path) ? detail.path : [],
      notFound: code === "NOT_FOUND",
      type: typeof code === "string" ? code : null,
    };
  });
}

function startsWith(path: readonly unknown[], start: readonly string[]) {
  return start.every((part, index) => path[index] === part);
}

/** Whether an error only left something out below `path`. */
export function below(error: AnswerError, path: readonly string[]): boolean {
  return error.path.length > path.length && startsWith(error.path, path);
}

/** Whether an error says that `path` itself does not exist. */
export function missing(error: AnswerError, path: readonly string[]): boolean {
  return (
    error.notFound &&
    error.path.length === path.length &&
    startsWith(error.path, path)
  );
}

/** The item at `path` without the fields an error turned into null. A null
 * that is left is the source's own "none". */
export function withoutFailed(
  item: Json,
  errors: readonly AnswerError[],
  path: readonly string[],
): Json {
  const failed = new Set(errors.map((error) => error.path[path.length]));
  return Object.fromEntries(
    Object.entries(item).filter(
      ([field, value]) => value !== null || !failed.has(field),
    ),
  );
}

/** Members of a list: all of them, or some with a gap. A list the answer does
 * not hold at all has no values. */
export type Members<Value> =
  | { readonly complete: true; readonly values: readonly Value[] }
  | { readonly complete: false; readonly values?: readonly Value[] };

/**
 * The members of a connection that `read` can carry, at most `limit`. A hidden
 * or unreadable member, one over the limit or another page makes it partial. A
 * partial list that shows no member has no values, because it is not empty.
 */
export function members<Value>(
  connection: unknown,
  read: (node: Json) => Value | undefined,
  limit: number,
): Members<Value> {
  const list = object(connection);
  if (!Array.isArray(list?.nodes)) return { complete: false };
  const values: Value[] = [];
  for (const node of list.nodes) {
    const fields = object(node);
    const value = fields && read(fields);
    if (value !== undefined) values.push(value);
  }
  const complete =
    object(list.pageInfo)?.hasNextPage === false &&
    values.length === list.nodes.length &&
    values.length <= limit;
  return complete || values.length > 0
    ? { values: values.slice(0, limit), complete }
    : { complete };
}

/** The values of a list that is whole. A shorter one would take back what it
 * leaves out. */
export function wholeList<Value>(
  list: Members<Value>,
): readonly Value[] | undefined {
  return list.complete ? list.values : undefined;
}

/** The cursor of the next page: null after the last one, undefined when the
 * answer does not say. */
export function nextCursor(connection: unknown): string | null | undefined {
  const page = object(object(connection)?.pageInfo);
  if (page?.hasNextPage === false) return null;
  return page?.hasNextPage === true && typeof page.endCursor === "string"
    ? page.endCursor
    : undefined;
}

/** The value a closed list of source names stands for. */
export function named<Value>(
  names: Readonly<Record<string, Value>>,
  name: unknown,
): Value | undefined {
  return typeof name === "string" && Object.hasOwn(names, name)
    ? names[name]
    : undefined;
}

/** The nodes of one page, or undefined when the answer does not hold them. */
export function nodesOf(connection: unknown): readonly unknown[] | undefined {
  const nodes = object(connection)?.nodes;
  return Array.isArray(nodes) ? nodes : undefined;
}

/** One list gathered over the pages of a read. */
export class Gathered {
  readonly nodes: unknown[] = [];
  cursor: string | null = null;
  done = false;
  readonly #seen = new Set<string | null>();

  /** Take the list's part of one page. False when the page does not hold its
   * nodes, does not say whether the list goes on, or names a page that was
   * already asked for. A finished list ignores later pages. */
  add(connection: unknown): boolean {
    if (this.done) return true;
    const nodes = nodesOf(connection);
    const next = nextCursor(connection);
    if (!nodes || next === undefined || this.#seen.has(next)) return false;
    this.#seen.add(next);
    this.nodes.push(...nodes);
    this.done = next === null;
    this.cursor = next ?? this.cursor;
    return true;
  }
}
