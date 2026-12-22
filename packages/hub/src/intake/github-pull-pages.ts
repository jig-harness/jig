// Scope: the pages of one pull request, which must describe one comparison
// and whose closing references are gathered over every page.
import { object } from "../server/wire.ts";
import { nextCursor, nodesOf } from "./graphql.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import { againstBaseTip, comparisonMoved } from "./github-readiness.ts";
import { type ReadHold, type ReadOutcome, unread } from "./read.ts";
import type { Json } from "./values.ts";

/** A read that gave no facts. */
export type Unread = {
  readonly ok: false;
  readonly failure: { readonly code: CoverageGapReason } & ReadHold;
};

/** A read that broke; a moved comparison may have to withdraw readiness. */
export function pullReadFailure(
  reason: CoverageGapReason,
  managed: boolean,
): Unread {
  const answer = unread(reason);
  return reason === "source-moved" && managed
    ? {
        ...answer,
        failure: { ...answer.failure, retireReadiness: true as const },
      }
    : answer;
}

/** What every page of one pull must agree on: both compared commits, the base
 * branch, and that nothing else about the pull changed. */
export function comparison(pull: Json): string {
  return JSON.stringify([
    pull.headRefOid,
    pull.headRefName,
    object(pull.headRepository)?.databaseId,
    pull.baseRefOid,
    pull.baseRefName,
    pull.updatedAt,
  ]);
}

/** The pages of one pull's closing references. A first page that cannot be
 * read leaves the whole read unread; one that breaks after some pages keeps
 * what it showed as a partial list, and so does a read that stops before the
 * last page. */
export class ClosingRead {
  readonly nodes: unknown[] = [];
  cursor: string | null = null;
  done = false;
  partial = false;
  readonly #seen = new Set<string | null>();

  /** Take the list's part of one page. False when the first page holds no
   * consistent list; after a page that did, the list ends as a partial one. */
  add(connection: unknown): boolean {
    if (this.done) return true;
    const nodes = nodesOf(connection);
    const next = nextCursor(connection);
    if (!nodes || next === undefined || this.#seen.has(next)) {
      if (this.nodes.length === 0) return false;
      this.partial = true;
      this.done = true;
      return true;
    }
    this.#seen.add(next);
    this.nodes.push(...nodes);
    this.done = next === null;
    this.cursor = next ?? this.cursor;
    return true;
  }

  /** What the read saw of the list, as `closingLinks` reads a connection. */
  connection(): unknown {
    const complete = this.done && !this.partial;
    return {
      ...(complete || this.nodes.length > 0 ? { nodes: this.nodes } : {}),
      pageInfo: complete
        ? { hasNextPage: false, endCursor: null }
        : { hasNextPage: true, endCursor: this.cursor },
    };
  }
}

/** Whether a later look at an open pull still shows the comparison read. */
export function stillCompares(
  current: ReadOutcome<
    | { readonly kind: "item"; readonly item: Json; readonly partial: boolean }
    | { readonly kind: "absent" }
  >,
  found: { readonly item: Json },
): boolean {
  if (!current.ok || current.value.kind !== "item" || current.value.partial)
    return false;
  const now = againstBaseTip(current.value.item);
  return (
    now.state === "OPEN" &&
    !comparisonMoved(now) &&
    comparison(now) === comparison(found.item)
  );
}
