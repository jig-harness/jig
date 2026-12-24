// Scope: what the stored items say about where an issue stands in the owner's
// priorities, and which issues the Hub started lately. Nothing here is read from
// a source: an issue's epics are the parents that the Hub already stores.
import { sql } from "drizzle-orm/sql";
import {
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import { workRepositoryId } from "./offer-scope.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { sourceItemOperations } from "./source-items.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { sourceItemOf } from "./work-id.ts";

/** One issue as a priorities record can name it: by its key or by a label. */
export interface NamedIssue {
  /** The key of its tracker: `#12` on GitHub. */
  readonly key: string | null;
  readonly labels: readonly string[];
}

export interface PriorityFacts extends NamedIssue {
  readonly priority: number | null;
  readonly assigned: boolean;
  /** Its parent, that one's parent and so on, the nearest first. */
  readonly above: readonly NamedIssue[];
  /** The chain of parents ends at one that the Hub never read, or in a circle. */
  readonly parentUnread: boolean;
}

export interface IssueStart extends SourceItemRef {
  readonly workId: string;
  readonly atMs: number;
  /** It is offered now, and no host took it yet. */
  readonly pending: boolean;
  /** The repository the issue belongs to, when a read named one. */
  readonly repositoryId?: string;
}

const MAX_DEPTH = 32;

const named = ({ issueKey, labels }: SourceItemView): NamedIssue => ({
  key: issueKey !== null && /^\d+$/.test(issueKey) ? `#${issueKey}` : issueKey,
  labels,
});

export function priorityFactOperations(read: Queries, now: () => number) {
  const { sourceItem } = sourceItemOperations(read);

  function chainOf(issue: SourceItemView) {
    const above: NamedIssue[] = [];
    const seen = new Set([issue.item]);
    let child = issue;
    for (;;) {
      const { presence, parentId, parentIssueRef, partition, item } = child;
      if (parentId === null)
        return {
          above,
          parentUnread:
            parentIssueRef !== undefined || presence.parentIssueId === "absent",
        };
      const name = parseStoredJson(item);
      const namespace = Array.isArray(name) ? name[0] : null;
      const parent = canonicalJson([namespace, parentId]);
      const view = sourceItem(partition, parent);
      if (!view || seen.has(parent) || seen.size > MAX_DEPTH)
        return { above, parentUnread: true };
      seen.add(parent);
      above.push(named(view));
      child = view;
    }
  }

  return {
    /** Undefined for an issue that the Hub does not know. */
    priorityFacts: ({ partition, item }: SourceItemRef) =>
      readQuery((): PriorityFacts | undefined => {
        const view = sourceItem(partition, item);
        return view?.kind === "issue"
          ? {
              ...named(view),
              priority: view.priority,
              assigned: view.assignee !== null,
              ...chainOf(view),
            }
          : undefined;
      }),

    /** The issues a host took since then, in that order, and after them the
     * ones that are offered now. Each attempt is a start of its own. */
    issueStarts(sinceMs: number): readonly IssueStart[] {
      const since = safeInteger(sinceMs, "start of the week");
      return readQuery(() => {
        const nowMs = safeInteger(now(), "Hub clock");
        const taken = read.all<{ work_id: string; at: bigint }>(
          sql`SELECT work_id,granted_ms AS at FROM attempt
            WHERE p='work' AND work_id>='issue:' AND work_id<'issue;' AND granted_ms>=${since}
            ORDER BY granted_ms,work_id,attempt_no`,
        );
        // Offers from older releases have no clock record. Use their expiry
        // less the longest regular lifetime as a stable lower bound.
        const offered = read.all<{ work_id: string; at: bigint }>(
          sql`SELECT o.work_id, COALESCE(c.occurred_ms, max(0, o.expires_ms - 600000)) AS at
            FROM offer o LEFT JOIN event_record c ON c.p=o.p AND c.family='issue-offer-clock'
              AND c.entity=o.work_id AND c.revision=1 AND c.binding=o.offer_id
            WHERE o.p='work' AND o.work_id>='issue:' AND o.work_id<'issue;'
              AND o.status='pending' AND o.expires_ms>${nowMs} ORDER BY o.work_id`,
        );
        return [
          ...taken.map(({ work_id, at }) => ({
            workId: work_id,
            atMs: storedInteger(at, "attempt.granted_ms"),
            pending: false,
          })),
          ...offered.map(({ work_id, at }) => ({
            workId: work_id,
            atMs: storedInteger(at, "offer start time"),
            pending: true,
          })),
        ].flatMap(({ workId, ...start }) => {
          const ref = sourceItemOf(workId);
          if (!ref) return [];
          const repositoryId = workRepositoryId(read, workId, ref);
          return [
            {
              ...ref,
              workId,
              ...start,
              ...(repositoryId === undefined ? {} : { repositoryId }),
            },
          ];
        });
      });
    },
  };
}
