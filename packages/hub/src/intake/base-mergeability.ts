import type { HubClock } from "../core/clock.ts";
import { MERGEABILITY_PAGE } from "../storage/base-mergeability.ts";
import { faultKind, type OnDefect } from "./defect.ts";
import type { GithubReader } from "./github-reader-types.ts";
import type { StoragePort } from "./storage-port.ts";

export type MergeabilityStorage = StoragePort<
  "baseMoveRevision" | "captureMergeability" | "recordMergeability"
>;

const POLL_MS = 90_000;
const COALESCE_MS = 5_000;
const RETRIES_MS = [5_000, 15_000] as const;

export interface MergeabilityOptions {
  readonly storage: MergeabilityStorage;
  readonly reader: Pick<GithubReader, "readMergeability">;
  readonly clock: HubClock;
  readonly onDefect: OnDefect;
}

/** One bounded page per request. A repository with up to 50 open pulls takes
 * one request, including the worst case where every answer is unknown. */
async function readRepository(
  { storage, reader, onDefect }: MergeabilityOptions,
  partition: string,
  repositoryId: string,
  signal: AbortSignal,
) {
  let after = 0;
  let unknown = false;
  while (!signal.aborted) {
    const captures = await storage.captureMergeability(partition, after);
    const last = captures.at(-1);
    if (!last) break;
    const result = await reader.readMergeability(
      repositoryId,
      captures.map(({ number }) => number),
      signal,
    );
    if (!result.ok) {
      if (result.failure.cause)
        onDefect({ stage: "read", partition, cause: result.failure.cause });
      return { unknown: false, hold: result.failure.holdUntilAtMs ?? 0 };
    }
    const batch = captures.flatMap((capture, index) => {
      const answer = result.value[index];
      if (answer === "closed") return [];
      if (!answer || answer.state === "unknown") unknown = true;
      return answer ? [{ ...capture, answer }] : [];
    });
    if (batch.length > 0) {
      const saved = await storage.recordMergeability(partition, batch);
      if (!saved.ok) {
        onDefect({ stage: "refresh", partition, cause: saved.code });
        return { unknown: false, hold: 0 };
      }
    }
    if (captures.length < MERGEABILITY_PAGE) break;
    after = last.number;
  }
  return { unknown, hold: 0 };
}

export async function watchBaseMergeability(
  options: MergeabilityOptions,
  {
    partition,
    repositoryId,
    bound,
    signal,
  }: {
    readonly partition: string;
    readonly repositoryId: string;
    readonly bound: () => boolean;
    readonly signal: AbortSignal;
  },
) {
  const { storage, clock } = options;
  let seen = 0;
  let nextPoll = 0;
  let nextChange = Infinity;
  let quotaUntil = 0;
  let retry = 0;
  while (!signal.aborted) {
    if (!bound()) {
      await clock.sleep(COALESCE_MS, signal);
      continue;
    }
    const now = clock.monotonicMs();
    const revision = await storage.baseMoveRevision(partition);
    if (revision !== seen) {
      seen = revision;
      nextChange = Math.min(nextChange, now + COALESCE_MS);
      retry = 0;
    }
    // A scheduled read due during the coalescing window joins that pass.
    const due = Math.max(
      quotaUntil,
      nextChange < Infinity ? nextChange : nextPoll,
    );
    if (due > now) {
      await clock.sleep(Math.min(COALESCE_MS, due - now), signal);
      continue;
    }
    let result: Awaited<ReturnType<typeof readRepository>>;
    try {
      result = await readRepository(options, partition, repositoryId, signal);
    } catch (error) {
      options.onDefect({
        stage: "refresh",
        partition,
        cause: faultKind(error),
      });
      result = { unknown: false, hold: 0 };
    }
    const finished = clock.monotonicMs();
    quotaUntil = finished + Math.max(0, result.hold - clock.wallMs());
    nextPoll = finished + POLL_MS;
    const delay = result.unknown ? RETRIES_MS[retry] : undefined;
    nextChange = delay === undefined ? Infinity : finished + delay;
    retry = delay === undefined ? 0 : retry + 1;
  }
}
