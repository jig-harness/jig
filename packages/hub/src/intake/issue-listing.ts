// Scope: the open issues of one repository, listed in bounded, governed reads.
// An issue that no delivery ever named becomes known this way, and so does a
// change whose delivery was lost.
import type {
  CoverageGapReason,
  HubStorage,
  SourceTarget,
} from "../storage/index.ts";
import { trackerPartition } from "../storage/index.ts";
import type { OnDefect } from "./defect.ts";
import type { ListedIssues } from "./github-reader.ts";
import type { ReadOutcome } from "./read.ts";
import type { SourceRefresher } from "./refresh.ts";
import type { StoragePort } from "./storage-port.ts";
import { PULL_BATCH_SIZE } from "./github-pull-batch.ts";
import type { GithubReader } from "./github-reader.ts";

export type IssueListerOptions = (
  | { readonly forgeId: string }
  | { readonly sourceInstanceId: string }
) & {
  readonly storage: StoragePort<"issuesToRead" | "listingStart">;
  readonly reader: {
    openIssues(
      namespace: string,
      cursor: string | null,
      signal?: AbortSignal,
    ): Promise<ReadOutcome<ListedIssues>>;
  };
  readonly refresher: Pick<SourceRefresher, "refreshUnmoved">;
  readonly nowMs: () => number;
  readonly onDefect: OnDefect;
  /** Maximum pages per pass; defaults to 10. */
  readonly maxPages?: number;
  /** Expected repository binding for a listed namespace, when configurable. */
  readonly repositoryFor?: (namespace: string) => string | null;
};

export interface ListingResult {
  /** The issues read in this pass. */
  readonly read: number;
  /** When the source can answer again, if a failure named it. */
  readonly holdUntilAtMs: number | null;
}

export interface IssueLister {
  list(repositoryId: string, signal: AbortSignal): Promise<ListingResult>;
}

/** Of 100 issues each, newest change first. */
const MAX_PAGES = 10;
const MAX_READS = 100;

/** After one of these, a read of any other issue would send nothing. */
export const ENDS_PASS: readonly CoverageGapReason[] = [
  "quota-wait",
  "budget-exhausted",
  "breaker-open",
  "cancelled",
];

/** Refresh the pulls opened by this Hub through the same intake as a delivery. */
export function createPullLister(options: {
  readonly targets: (repositoryId: string) => readonly SourceTarget[];
  readonly refresher: Pick<SourceRefresher, "refreshBatch">;
  readonly reader: Pick<GithubReader, "readPulls">;
  readonly onDefect: OnDefect;
}): IssueLister {
  const { reader, refresher } = options;
  return {
    async list(repositoryId, signal) {
      const targets = options.targets(repositoryId);
      let read = 0;
      for (
        let index = 0;
        index < targets.length && !signal.aborted;
        index += PULL_BATCH_SIZE
      ) {
        const batch = targets.slice(index, index + PULL_BATCH_SIZE);
        const first = batch[0];
        if (!first) break;
        const results = await refresher.refreshBatch(batch, (idle) =>
          reader.readPulls(repositoryId, idle, signal),
        );
        for (const result of results) {
          if (result.kind === "refused")
            options.onDefect({
              stage: "refresh",
              partition: first.partition,
              cause: result.code,
            });
          if (result.kind === "unread" && ENDS_PASS.includes(result.reason))
            return { read, holdUntilAtMs: result.holdUntilAtMs };
          read += 1;
        }
      }
      return { read, holdUntilAtMs: null };
    },
  };
}

type Listing = Omit<
  Parameters<HubStorage["issuesToRead"]>[0],
  "nowMs" | "since"
>;

export function createIssueLister(options: IssueListerOptions): IssueLister {
  const { storage, reader, refresher, nowMs } = options;
  const maxPages = options.maxPages ?? MAX_PAGES;
  const partition = trackerPartition(
    "sourceInstanceId" in options ? options.sourceInstanceId : options.forgeId,
  );

  /** What the pages that arrived hold, and when a failed one may be asked for
   * again. Only a listing with its last page is complete. */
  async function listOpen(namespace: string, signal: AbortSignal) {
    const issues: ListedIssues["issues"][number][] = [];
    const listing = (complete: boolean): Listing => ({
      partition,
      namespace,
      issues,
      complete,
    });
    let cursor: string | null = null;
    for (let page = 1; page <= maxPages; page += 1) {
      const answer: ReadOutcome<ListedIssues> = await reader.openIssues(
        namespace,
        cursor,
        signal,
      );
      if (!answer.ok) {
        const { cause, holdUntilAtMs } = answer.failure;
        if (cause !== undefined)
          options.onDefect({ stage: "read", partition, cause });
        return { listing: listing(false), holdUntilAtMs };
      }
      issues.push(...answer.value.issues);
      cursor = answer.value.next;
      if (cursor === null) break;
    }
    return { listing: listing(cursor === null), holdUntilAtMs: null };
  }

  return {
    async list(repositoryId, signal) {
      const since = await storage.listingStart(partition);
      const { listing, holdUntilAtMs } = await listOpen(repositoryId, signal);
      const due = await storage.issuesToRead({
        ...listing,
        nowMs: nowMs(),
        since,
        ...(options.repositoryFor === undefined
          ? {}
          : { expectedRepositoryId: options.repositoryFor(repositoryId) }),
      });
      let read = 0;
      for (const captured of due.slice(0, MAX_READS)) {
        // Another read of one that was read or delivered since would end an
        // offer that rests on it.
        const result = await refresher.refreshUnmoved(captured, signal);
        if (result === undefined) continue;
        if (result.kind === "refused")
          options.onDefect({
            stage: "refresh",
            partition,
            cause: result.code,
          });
        if (result.kind === "unread" && ENDS_PASS.includes(result.reason))
          return { read, holdUntilAtMs: result.holdUntilAtMs };
        read += 1;
      }
      return { read, holdUntilAtMs };
    },
  };
}
