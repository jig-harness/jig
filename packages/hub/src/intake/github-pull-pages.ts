// Scope: the pages of one pull request, which must describe one comparison,
// and what a read that breaks between them may keep.
import { object } from "../server/wire.ts";
import { closingLinks, type GithubContext } from "./github-facts.ts";
import type { Gathered } from "./graphql.ts";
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

/** Failures that say nothing about whose repository this is. Whatever else ends
 * a read, such as a source that left the Hub or a pull that moved, also takes
 * back what the earlier pages showed. */
const KEEPS_SEEN: ReadonlySet<CoverageGapReason> = new Set([
  "unreachable",
  "server-fault",
  "breaker-open",
  "budget-exhausted",
  "budget-unavailable",
  "quota-wait",
  "local-contention",
  "reservation-unknown",
  "store-unavailable",
  "deadline-passed",
  "invalid-reply",
  "incomplete-read",
]);
/** Failures of an answer that did come, and that can hide a closing link. */
const HIDES_LINKS: ReadonlySet<CoverageGapReason> = new Set([
  "invalid-reply",
  "incomplete-read",
]);

/** A failed read with the closing references that its pages did show. */
export function withSeenClosing(
  failed: Unread,
  closing: Gathered,
  context: Pick<GithubContext, "forgeId" | "repositoryId">,
): Unread {
  const { nodes, done } = closing;
  const keeps = nodes.length > 0 ? KEEPS_SEEN : HIDES_LINKS;
  // A whole list that is empty hides nothing.
  if (!keeps.has(failed.failure.code) || (done && nodes.length === 0))
    return failed;
  const { links } = closingLinks(nodes, context);
  return { ...failed, failure: { ...failed.failure, closing: links } };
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
