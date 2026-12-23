import { readSent, unread } from "./read.ts";
import type { HubClock } from "../core/clock.ts";
import { MERGEABILITY_PAGE } from "../storage/base-mergeability.ts";
import { faultKind, type OnDefect, reportReadFailure } from "./defect.ts";
import { MERGEABILITY_LIMIT } from "./github-base-mergeability.ts";
import type { GithubReader } from "./github-reader-types.ts";
import type { StoragePort } from "./storage-port.ts";

export type MergeabilityStorage = StoragePort<
  "captureMergeability" | "recordMergeability" | "reconcilePublishedBaseMoves"
>;

const SLOT_MS = 60_000;
const RECONCILE_MS = 5_000;
const VIEW_MS = 600_000;

export function mergeabilityViews() {
  const views = new Map<string, Map<number, { at: number; again: number }>>();
  return {
    note(repositoryId: string, number: number, now: number, again: boolean) {
      const pulls = views.get(repositoryId) ?? new Map();
      const prior = pulls.get(number);
      pulls.set(number, { at: now, again: again ? now : (prior?.again ?? 0) });
      views.set(repositoryId, pulls);
    },
    recent(repositoryId: string, now: number) {
      const pulls = views.get(repositoryId);
      for (const [number, view] of pulls ?? [])
        if (view.at + VIEW_MS <= now) pulls?.delete(number);
      return pulls;
    },
  };
}

export interface MergeabilityOptions {
  readonly storage: MergeabilityStorage;
  readonly reader: Pick<GithubReader, "readMergeability">;
  readonly clock: HubClock;
  readonly onDefect: OnDefect;
  readonly views: ReturnType<typeof mergeabilityViews>;
}

export interface MergeabilityRepository {
  readonly partition: string;
  readonly repositoryId: string;
  readonly bound: () => boolean;
}

type Capture = Awaited<
  ReturnType<MergeabilityStorage["captureMergeability"]>
>[number];

async function duePulls(
  { storage, views }: MergeabilityOptions,
  { partition, repositoryId }: MergeabilityRepository,
  now: number,
  limit: number,
) {
  const recent = views.recent(repositoryId, now);
  const selection = { now, ...(recent ? { views: recent } : {}) };
  const pulls: Capture[] = [];
  let after = "";
  while (pulls.length < limit) {
    const page = await storage.captureMergeability(partition, after, selection);
    pulls.push(...page.filter(({ due }) => due).slice(0, limit - pulls.length));
    const last = page.at(-1);
    if (!last || page.length < MERGEABILITY_PAGE) break;
    after = last.target;
  }
  return pulls;
}

async function dueRepositories(
  options: MergeabilityOptions,
  repositories: readonly MergeabilityRepository[],
): Promise<
  readonly { repository: MergeabilityRepository; captures: Capture[] }[]
> {
  const batch = [];
  const now = options.clock.wallMs();
  let remaining = MERGEABILITY_LIMIT;
  for (const repository of repositories) {
    if (!repository.bound()) continue;
    const captures = await duePulls(options, repository, now, remaining);
    if (captures.length === 0) continue;
    batch.push({ repository, captures });
    remaining -= captures.length;
    if (remaining === 0) break;
  }
  return batch;
}

function reportBatchFailure(
  onDefect: OnDefect,
  batch: Awaited<ReturnType<typeof dueRepositories>>,
  firstPartition: string,
  failure: ReturnType<typeof unread>["failure"],
) {
  const { code, cause } = failure;
  if (code === "invalid-reply" || code === "incomplete-read") {
    for (const { captures } of batch)
      for (const { partition, target } of captures)
        reportReadFailure(onDefect, partition, target, failure);
  } else if (cause !== undefined) {
    onDefect({ stage: "read", partition: firstPartition, cause });
  }
}

async function readOwner(
  options: MergeabilityOptions,
  repositories: readonly MergeabilityRepository[],
  signal: AbortSignal,
  heldUntil: number,
) {
  const { storage, reader, onDefect, clock } = options;
  const batch = await dueRepositories(options, repositories);
  const first = batch[0];
  if (!first || signal.aborted) return heldUntil;
  const targets = new Map<string, Capture>();
  for (const { repository, captures } of batch)
    for (const capture of captures)
      targets.set(`${repository.repositoryId}\0${capture.number}`, capture);
  const reportInvalid = (repositoryId: string, number: number) => {
    const capture = targets.get(`${repositoryId}\0${number}`);
    if (capture)
      reportReadFailure(onDefect, capture.partition, capture.target, {
        code: "invalid-reply",
        holdUntilAtMs: null,
      });
  };
  const askedAt = clock.wallMs();
  const allowed = askedAt >= heldUntil;
  const result = allowed
    ? await reader.readMergeability(
        batch.map(({ repository, captures }) => ({
          repositoryId: repository.repositoryId,
          numbers: captures.map(({ number }) => number),
        })),
        signal,
        reportInvalid,
      )
    : unread("quota-wait", heldUntil, undefined, false);
  const sent = result.ok || readSent(result.failure);
  if (!result.ok)
    reportBatchFailure(
      onDefect,
      batch,
      first.repository.partition,
      result.failure,
    );
  for (const [
    index,
    {
      repository: { partition },
      captures,
    },
  ] of batch.entries()) {
    const answers = result.ok ? result.value[index] : undefined;
    const saved = await storage.recordMergeability(
      partition,
      captures.map((capture, slot) => ({
        ...capture,
        answer: answers?.[slot] ?? null,
      })),
      askedAt,
      sent,
    );
    if (!saved.ok) onDefect({ stage: "refresh", partition, cause: saved.code });
  }
  return result.ok ? 0 : (result.failure.holdUntilAtMs ?? 0);
}

async function reconcilePublished(
  options: MergeabilityOptions,
  repositories: readonly MergeabilityRepository[],
) {
  for (const { partition, bound } of repositories) {
    if (!bound()) continue;
    try {
      const result =
        await options.storage.reconcilePublishedBaseMoves(partition);
      if (!result.ok)
        options.onDefect({ stage: "refresh", partition, cause: result.code });
    } catch (error) {
      options.onDefect({
        stage: "refresh",
        partition,
        cause: faultKind(error),
      });
    }
  }
}

/** At most one bounded query per owner per minute. Rotate the first repository
 * so a shared request does not always draw from the same background share. */
export async function watchBaseMergeability(
  options: MergeabilityOptions,
  repositories: readonly MergeabilityRepository[],
  signal: AbortSignal,
) {
  const { clock } = options;
  let next = 0;
  let first = 0;
  let heldUntil = 0;
  while (!signal.aborted) {
    await reconcilePublished(options, repositories);
    if (clock.monotonicMs() >= next) {
      next = clock.monotonicMs() + SLOT_MS;
      const rotated = [
        ...repositories.slice(first),
        ...repositories.slice(0, first),
      ];
      first = (first + 1) % Math.max(1, repositories.length);
      try {
        heldUntil = await readOwner(options, rotated, signal, heldUntil);
      } catch (error) {
        options.onDefect({
          stage: "refresh",
          partition: rotated[0]?.partition ?? "work",
          cause: faultKind(error),
        });
      }
    }
    await clock.sleep(RECONCILE_MS, signal);
  }
}
