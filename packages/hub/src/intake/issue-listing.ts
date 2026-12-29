// Scope: the open issues of one repository, listed in bounded, governed reads.
// An issue that no delivery ever named becomes known this way, and so does a
// change whose delivery was lost.
import { measureLoopWork, observeLoopPass } from "../adapters/loop-stalls.ts";
import type {
  CapturedTarget,
  CoverageGapReason,
  HubStorage,
  RecoveredHubStorage,
} from "../storage/index.ts";
import { trackerPartition } from "../storage/index.ts";
import { PULL_POLL_LIMIT } from "../storage/pull-readiness.ts";
import { type OnDefect, reportReadFailure } from "./defect.ts";
import type { ListedIssues } from "./github-reader.ts";
import type { ReadHold, ReadOutcome } from "./read.ts";
import { type ReadFirst, readAllFirst } from "./read-first.ts";
import type { SourceRefresher } from "./refresh.ts";
import type { StoragePort } from "./storage-port.ts";
import { PULL_BATCH_SIZE } from "./github-pull-batch.ts";
import type { GithubReader } from "./github-reader.ts";

export type IssueListerOptions = (
  | { readonly forgeId: string }
  | { readonly sourceInstanceId: string }
) & {
  readonly storage: StoragePort<"issuesToRead" | "listingStart"> & {
    readonly recordRepoHoldLabels?: RecoveredHubStorage["recordRepoHoldLabels"];
  };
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
  /** The source refused or put off this pass, so facts may be missing. */
  readonly short?: boolean;
}

export interface IssueLister {
  list(repositoryId: string, signal: AbortSignal): Promise<ListingResult>;
  /** Whether a listing should begin now, before the wait for it is over. */
  isDue?(): boolean;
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

/** After one of these, another read is likely to fail in the same way. */
export const RETRY_PAGE: readonly CoverageGapReason[] = [
  ...ENDS_PASS,
  "unreachable",
  "server-fault",
  "deadline-passed",
  "budget-unavailable",
];

/** Refresh the pulls opened by this Hub through the same intake as a delivery. */
export function createPullLister(options: {
  readonly targets: (repositoryId: string) => readonly CapturedTarget[];
  readonly refresher: Pick<
    SourceRefresher,
    "refreshBatch" | "recordSkippedReadiness"
  >;
  readonly reader: Pick<GithubReader, "readPulls">;
  readonly readFirst?: ReadFirst | undefined;
  readonly onDefect: OnDefect;
}): IssueLister {
  const { reader, refresher } = options;

  /** Let what waits for its first full read go first. Answers the pulls of
   * `next` that are still to be read. */
  async function unread(
    next: readonly CapturedTarget[],
    partition: string,
    done: Set<string>,
    signal: AbortSignal,
  ) {
    const firstRead = await readAllFirst(options.readFirst, partition, signal);
    return measureLoopWork(() => {
      for (const read of firstRead) done.add(read);
      return next.filter(({ target }) => !done.has(target));
    });
  }

  return {
    async list(repositoryId, signal) {
      const due = observeLoopPass("source-pulls.targets", () =>
        options.targets(repositoryId),
      );
      const targets = due.slice(0, PULL_POLL_LIMIT);
      let read = 0;
      const done = new Set<string>();
      for (
        let index = 0;
        index < targets.length && !signal.aborted;
        index += PULL_BATCH_SIZE
      ) {
        const next = targets.slice(index, index + PULL_BATCH_SIZE);
        const first = next[0];
        if (!first) break;
        const batch = await observeLoopPass("source-pulls.first-reads", () =>
          unread(next, first.partition, done, signal),
        );
        read += next.length - batch.length;
        const results = await observeLoopPass("source-pulls.refresh", () =>
          refresher.refreshBatch(
            batch,
            (idle) =>
              observeLoopPass("source-pulls.read", () =>
                reader.readPulls(repositoryId, idle, signal),
              ),
            signal,
            "source-pulls.read",
          ),
        );
        for (const result of results) {
          if (result.kind === "refused")
            options.onDefect({
              stage: "refresh",
              partition: first.partition,
              cause: result.code,
            });
          if (result.kind === "unread" && ENDS_PASS.includes(result.reason)) {
            await observeLoopPass("source-pulls.skipped-readiness", () =>
              refresher.recordSkippedReadiness(
                due
                  .slice(index + next.length)
                  .filter(({ target }) => !done.has(target)),
                result.reason,
                result.holdUntilAtMs,
              ),
            );
            return { read, holdUntilAtMs: result.holdUntilAtMs, short: true };
          }
          read += 1;
        }
      }
      return { read, holdUntilAtMs: null };
    },
  };
}

type Listing = Omit<Parameters<HubStorage["issuesToRead"]>[0], "nowMs">;

export function createIssueLister(options: IssueListerOptions): IssueLister {
  const { storage, reader, refresher, nowMs } = options;
  const maxPages = options.maxPages ?? MAX_PAGES;
  const partition = trackerPartition(
    "sourceInstanceId" in options ? options.sourceInstanceId : options.forgeId,
  );

  type Issue = ListedIssues["issues"][number];
  const continued = new Map<
    string,
    { cursor: string; since: number; issues: Map<string, Issue> }
  >();
  const pending = new Map<string, readonly CapturedTarget[]>();

  /** Reconcile missing issues only after traversing the entire listing.
   * Each segment can refresh the issues it sees before the traversal ends. */
  async function listOpen(
    namespace: string,
    since: number,
    signal: AbortSignal,
  ) {
    const earlier = continued.get(namespace);
    continued.delete(namespace);
    const all = earlier?.issues ?? new Map<string, Issue>();
    const started = earlier?.since ?? since;
    const resumeAt = (cursor: string | null) => {
      if (cursor !== null)
        continued.set(namespace, { cursor, since: started, issues: all });
    };
    const segment: Issue[] = [];
    const listing = (complete: boolean): Listing => ({
      partition,
      namespace,
      issues: complete ? [...all.values()] : segment,
      complete,
      since: complete ? started : since,
    });
    function failedPage(
      failure: ReadHold & { code: CoverageGapReason },
      cursor: string | null,
    ) {
      const { code, holdUntilAtMs } = failure;
      if (RETRY_PAGE.includes(code)) resumeAt(cursor);
      const scope = { kind: "issues", namespace } as const;
      reportReadFailure(options.onDefect, partition, scope, failure);
      return { listing: listing(false), holdUntilAtMs, short: true };
    }
    let cursor = earlier?.cursor ?? null;
    for (let page = 1; page <= maxPages; page += 1) {
      const answer: ReadOutcome<ListedIssues> = await reader.openIssues(
        namespace,
        cursor,
        signal,
      );
      if (!answer.ok) return failedPage(answer.failure, cursor);
      if (answer.value.holdLabels !== undefined)
        await storage.recordRepoHoldLabels?.(
          namespace,
          answer.value.holdLabels,
          answer.value.holdLabelsObservedAtMs ?? nowMs(),
        );
      segment.push(...answer.value.issues);
      for (const issue of answer.value.issues) all.set(issue.itemId, issue);
      cursor = answer.value.next;
      if (cursor === null) break;
    }
    if (cursor !== earlier?.cursor) resumeAt(cursor);
    return {
      listing: listing(cursor === null),
      holdUntilAtMs: null,
      short: false,
    };
  }

  async function nextReads(repositoryId: string, signal: AbortSignal) {
    const remaining = pending.get(repositoryId);
    if (remaining) return { due: remaining, holdUntilAtMs: null, short: false };
    const since = await storage.listingStart(partition);
    const { listing, holdUntilAtMs, short } = await listOpen(
      repositoryId,
      since,
      signal,
    );
    const due = await storage.issuesToRead({
      ...listing,
      nowMs: nowMs(),
      ...(options.repositoryFor === undefined
        ? {}
        : { expectedRepositoryId: options.repositoryFor(repositoryId) }),
    });
    return { due, holdUntilAtMs, short };
  }

  return {
    async list(repositoryId, signal) {
      const { due, holdUntilAtMs, short } = await nextReads(
        repositoryId,
        signal,
      );
      let read = 0;
      let consumed = 0;
      const finish = (hold: number | null, ended = short): ListingResult => {
        if (consumed < due.length)
          pending.set(repositoryId, due.slice(consumed));
        else pending.delete(repositoryId);
        return {
          read,
          holdUntilAtMs: hold,
          ...(ended ? { short: true } : {}),
        };
      };
      for (const captured of due) {
        if (read >= MAX_READS || signal.aborted) break;
        consumed += 1;
        // A newer read or delivery supersedes a captured target.
        const result = await refresher.refreshUnmoved(captured, signal);
        if (result === undefined) continue;
        if (result.kind === "refused")
          options.onDefect({
            stage: "refresh",
            partition: captured.partition,
            cause: result.code,
          });
        if (result.kind === "unread" && ENDS_PASS.includes(result.reason))
          return finish(result.holdUntilAtMs, true);
        read += 1;
      }
      return finish(holdUntilAtMs);
    },
  };
}
