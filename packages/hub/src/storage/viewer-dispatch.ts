// Scope: direct dashboard dispatch (`OP-VIEW-21`): replay lookup, known base
// lookup, and the single atomic decision that checks viewer authority,
// obstacles, revision, the newest attempt shown, labels, blockers and
// quarantine, records one offer and its host-feed event, and saves the keyed
// replay receipt.
import { operatesOn } from "../core/viewer/access.ts";
import type {
  RequestRecordedReply,
  WorkDispatchRequest,
} from "@jig/protocol/contract";
import { matchedHoldLabel } from "@jig/protocol/hold-labels";
import { sql } from "drizzle-orm/sql";
import type { ViewerAccess, ViewerResult } from "../core/viewer/ports.ts";
import {
  changed,
  type Decision,
  first,
  HubStorageError,
  type Queries,
  readQuery,
  refuse,
  storedInteger,
  unchanged,
} from "./connection.ts";
import {
  decidedNow,
  hostGrantMatches,
  parseStoredJson,
  quarantined,
  trackerPartition,
} from "./records.ts";
import {
  closersDue,
  type LinkedPull,
  linkedPullsInTheWay,
} from "./linked-pulls.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { type HeldSources, sourceIds } from "./source-bindings.ts";
import { checkReplay, replayIdentity, saveReplay } from "./replay.ts";
import { repoHoldLabels } from "./repo-hold-labels.ts";
import { ownClaimStands } from "./returned-dispatch.ts";
import { sourceItemOperations } from "./source-items.ts";
import type { SourceItemView, SourceTarget } from "./source-model.ts";
import {
  offerEvidenceMatches,
  pickupBlocked,
  readUpToDate,
} from "./source-reads.ts";
import type { WorkOffer } from "./work.ts";
import type { OfferTerms } from "./offers.ts";

type DispatchReceipt = Omit<
  Pick<
    RequestRecordedReply["payload"],
    "requestId" | "requestRevision" | "recordedAtMs"
  >,
  never
> & { readonly state: "applied" };

interface DispatchReplay {
  readonly repoId: string;
  readonly receipt: DispatchReceipt;
}

export interface ViewerDispatchCaller {
  readonly message: WorkDispatchRequest;
  /** In place of the message's own, which the dispatch's reads may outdate. */
  readonly expectedEvidenceRevision?: number;
  readonly access: ViewerAccess;
  readonly signal: AbortSignal;
  readonly verify: () => ViewerResult<undefined>;
}

interface OfferHelpers {
  readonly offerSources: (terms: OfferTerms) => readonly string[];
  readonly held: HeldSources;
  readonly heldTargets: (
    tx: Queries,
    terms: OfferTerms,
  ) => WorkOffer["targets"];
  readonly obstacle: (
    tx: Queries,
    work: Pick<OfferTerms, "workId" | "target" | "targets">,
    nowMs: number,
  ) => Decision;
  readonly recordOffer: (
    tx: Queries,
    terms: OfferTerms,
    targets: WorkOffer["targets"],
    nowMs: number,
  ) => Decision;
}

const SHA = /^[a-f0-9]{40}$/;

function readReplayReceipt(value: unknown): DispatchReplay {
  const replay = value as DispatchReplay | undefined;
  if (
    typeof replay?.repoId !== "string" ||
    typeof replay.receipt?.requestId !== "string" ||
    replay.receipt.state !== "applied" ||
    replay.receipt.requestRevision !== 1 ||
    !Number.isSafeInteger(replay.receipt.recordedAtMs)
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid viewer dispatch receipt",
    );
  return replay;
}

function checkViewerAccess(
  caller: ViewerDispatchCaller,
  nowMs: number,
): Extract<Decision, { ok: false }> | undefined {
  const { access, signal } = caller;
  if (
    access.audience !== "browser" ||
    access.principalKind !== "human" ||
    !access.capabilities.includes("work.operate") ||
    !access.capabilities.includes("work.read")
  )
    return refuse("outside-scope");
  if (signal.aborted) return refuse("deadline-passed");
  if (access.grantExpiresAtMs <= nowMs || !caller.verify().ok)
    return refuse("grant-stale");
  return undefined;
}

function currentEvidenceRevision(
  tx: Queries,
  workId: string,
  itemRevision: number,
): number {
  const order = first<{ evidence_rev: bigint }>(
    tx,
    sql`SELECT evidence_rev FROM work_order WHERE p='work' AND work_id=${workId}`,
  );
  return order
    ? storedInteger(order.evidence_rev, "work_order.evidence_rev", 1)
    : itemRevision;
}

/** A tracker names its states itself, so only their place in the workflow
 * tells whether the issue is open. */
function isClosed(item: SourceItemView, tracked: boolean): boolean {
  if (!tracked) return item.state !== "open";
  const { workflow, closedAtMs } = item;
  return closedAtMs !== null || workflow === "done" || workflow === "cancelled";
}

export function checkTrackerQueue({
  workflow,
  assignee,
  assigneeId,
  presence,
}: SourceItemView) {
  if (workflow === "in-progress" || assignee !== null || assigneeId !== null)
    return refuse("already-claimed");
  if (
    presence.assignee !== "null" ||
    (workflow !== "queued" && workflow !== "backlogged")
  )
    return refuse("work-unavailable");
  return undefined;
}

function issueHoldRefusal(
  tx: Queries,
  labels: readonly string[],
  repositoryId: string | null,
): Extract<Decision, { ok: false }> | undefined {
  const holdLabels = repoHoldLabels(tx, repositoryId);
  if (holdLabels === null) return refuse("work-unavailable");
  return matchedHoldLabel(labels, holdLabels) ? refuse("work-held") : undefined;
}

/** The Hub itself goes on with a claim of its own that still stands. A person
 * who dispatches the issue is told of it. */
const queueRefusal = (
  tx: Queries,
  { workId, evaluated }: Pick<OfferTerms, "workId" | "evaluated">,
  item: SourceItemView,
) =>
  evaluated && ownClaimStands(tx, workId, item)
    ? undefined
    : checkTrackerQueue(item);

export function checkIssueReady(
  tx: Queries,
  terms: OfferTerms,
  expectedEvidenceRevision?: number,
): Extract<Decision, { ok: false }> | undefined {
  const [input] = terms.inputs;
  if (!input) return refuse("stale-evidence");
  const item = sourceItemOperations(tx).sourceItem(
    input.partition,
    input.target,
  );
  if (!item || item.repositoryId !== terms.publishTo.repositoryId)
    return refuse("not-found");
  const evidence = currentEvidenceRevision(
    tx,
    terms.workId,
    item.evidenceRevision,
  );
  if ((expectedEvidenceRevision ?? evidence) !== evidence)
    return refuse("stale-revision");
  const tracked =
    input.partition !== trackerPartition(terms.publishTo.sourceInstanceId);
  return issueRefusal(tx, terms, item, tracked);
}

/** What the Hub's last read of an issue refuses, for an offer and for what Work
 * says of a dispatch. */
export function issueRefusal(
  tx: Queries,
  terms: Pick<OfferTerms, "workId" | "inputs" | "evaluated">,
  item: SourceItemView,
  tracked: boolean,
): Extract<Decision, { ok: false }> | undefined {
  const [input] = terms.inputs;
  if (!input) return refuse("stale-evidence");
  if (isClosed(item, tracked)) return refuse("attempt-closed");
  const { issueLabels, blockedBy } = item.families;
  if (!issueLabels || issueLabels.coverage === "unknown")
    return refuse("work-unavailable");
  const held = issueHoldRefusal(tx, item.labels, item.repositoryId);
  if (held) return held;
  if (!blockedBy || blockedBy.coverage === "unknown")
    return refuse("work-unavailable");
  if (pickupBlocked(tx, terms.inputs)) return refuse("effect-forbidden");
  const queueProblem = tracked ? queueRefusal(tx, terms, item) : undefined;
  return (
    queueProblem ??
    (offerEvidenceMatches(tx, input, true)
      ? undefined
      : refuse("stale-evidence"))
  );
}

/** Whether the page showed another attempt than the newest one: `null` says it
 * showed none. A request that names nothing is decided as before. */
function attemptUnseen(
  tx: Queries,
  workId: string,
  shown: number | null | undefined,
): boolean {
  if (shown === undefined) return false;
  const row = first<{ newest: bigint | null }>(
    tx,
    sql`SELECT max(attempt_no) AS newest FROM attempt WHERE p='work' AND work_id=${workId}`,
  );
  const newest =
    row && row.newest !== null
      ? storedInteger(row.newest, "attempt.attempt_no", 1)
      : null;
  return newest !== shown;
}

function knownBaseFromOffers(
  db: Queries,
  forgeId: string,
  repositoryId: string,
  baseBranch: string,
): { baseBranch: string; baseSha: string } | undefined {
  // The work ID identifies the tracker issue. The branch target identifies
  // the repository where the Hub offered to run it.
  const rows = db.all<{ delta: string }>(
    sql`SELECT d.delta FROM stream_delta AS d
      JOIN offer AS o ON o.p=d.p AND o.offer_id=json_extract(d.delta,'$.offerId')
      WHERE d.p='work' AND d.audience='dispatcher'
        AND json_extract(d.delta,'$.target.targetKind')='pickup'
        AND EXISTS (
          SELECT 1 FROM json_each(o.payload,'$.targets') AS t
          WHERE json_extract(t.value,'$.kind')='branch'
            AND json_extract(json_extract(t.value,'$.id'),'$[0]')=${forgeId}
            AND json_extract(json_extract(t.value,'$.id'),'$[1]')=${repositoryId}
        )
      ORDER BY d.stream_seq DESC LIMIT 16`,
  );
  for (const row of rows) {
    const body = parseStoredJson(row.delta) as
      | { target?: { baseBranch?: unknown; baseSha?: unknown } }
      | undefined;
    const branch = body?.target?.baseBranch;
    const sha = body?.target?.baseSha;
    if (typeof sha === "string" && SHA.test(sha) && branch === baseBranch)
      return { baseBranch, baseSha: sha };
  }
  return undefined;
}

export function viewerDispatchOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  helpers: OfferHelpers,
) {
  function identityOf(
    principalId: string,
    message: WorkDispatchRequest,
    nowMs: number,
  ) {
    return {
      ...replayIdentity(
        principalId,
        "OP-VIEW-21",
        { id: message.id, idempotencyKey: message.payload.idempotencyKey },
        message.payload,
        nowMs,
      ),
      messageId: null,
    };
  }

  return {
    /** Whether the Hub has already confirmed the newest change of `item`. */
    readUpToDate(item: SourceTarget): boolean {
      return readQuery(() => readUpToDate(read, item));
    },

    /** The pull requests that keep new work on this issue from starting. */
    linkedPullsInTheWay(workId: string): readonly LinkedPull[] {
      return readQuery(() => linkedPullsInTheWay(read, workId));
    },

    /** Whether the issue must be read again before it can start by itself. */
    closersDue: (workId: string, nowMs: number): boolean =>
      readQuery(() => closersDue(read, workId, nowMs)),

    /** The configured base branch at the commit of the last stored offer.
     * With no configured branch, an earlier offer does not show which branch
     * is the default one now. */
    knownRepoBase(
      forgeId: string,
      repositoryId: string,
      baseBranch?: string,
    ): { baseBranch: string; baseSha: string } | undefined {
      if (baseBranch === undefined) return undefined;
      return readQuery(() =>
        knownBaseFromOffers(read, forgeId, repositoryId, baseBranch),
      );
    },

    /** Whether the page that sent a dispatch showed another attempt than the
     * newest one. */
    attemptUnseen(workId: string, shown: number | null | undefined): boolean {
      return readQuery(() => attemptUnseen(read, workId, shown));
    },

    /** Check whether a viewer dispatch idempotency key already committed. */
    findViewerDispatchReplay(
      principalId: string,
      message: WorkDispatchRequest,
    ) {
      return readQuery(() => {
        const checked = checkReplay(
          read,
          identityOf(principalId, message, now()),
          "work",
        );
        if (checked.kind === "new") return { kind: "new" as const };
        if (checked.kind === "conflict") return { kind: "conflict" as const };
        return {
          kind: "prior" as const,
          ...readReplayReceipt(checked.outcome),
        };
      });
    },

    /** Atomically validate viewer grant, replay, quarantine, obstacles,
     * revision, labels and blockers, then record one offer and replay receipt. */
    dispatchViewerWork(asked: OfferTerms, caller: ViewerDispatchCaller) {
      const terms = { ...asked, byPerson: true as const };
      const { offerId } = terms;
      const sources = helpers.offerSources(terms);
      const { message, access } = caller;
      return mutate(
        "work",
        ["directory", ...sources],
        (tx, opId) => {
          const { nowMs } = decidedNow({ nowMs: 0 }, now);
          const denied = checkViewerAccess(caller, nowMs);
          if (denied) return denied;
          const identity = identityOf(access.principalId, message, nowMs);
          const prior = checkReplay(tx, identity, "work");
          if (prior.kind === "conflict") return refuse("key-reused");
          if (prior.kind === "prior") {
            const { repoId, receipt } = readReplayReceipt(prior.outcome);
            return operatesOn(access, repoId)
              ? { ...unchanged, receipt }
              : refuse("not-found");
          }
          if (quarantined(tx, nowMs)) return refuse("quarantine-active");
          if (!hostGrantMatches(tx, "work", { ...terms, nowMs }))
            return refuse("grant-unavailable");
          const targets = helpers.heldTargets(tx, terms);
          if (helpers.held(tx, sourceIds(targets)))
            return refuse("recovery-paused");
          // An attempt the page did not show is refused as such, also while
          // it is open.
          if (attemptUnseen(tx, terms.workId, message.payload.attempt))
            return refuse("stale-revision");
          const free = helpers.obstacle(tx, { ...terms, targets }, nowMs);
          if (!free.ok) return free;
          const issueProblem = checkIssueReady(
            tx,
            terms,
            caller.expectedEvidenceRevision ??
              message.payload.expectedEvidenceRevision,
          );
          if (issueProblem) return issueProblem;
          const stored = helpers.recordOffer(tx, terms, targets, nowMs);
          if (!stored.ok) return stored;
          const receipt: DispatchReceipt = {
            requestId: offerId,
            requestRevision: 1,
            state: "applied",
            recordedAtMs: nowMs,
          };
          saveReplay(tx, identity, "work", opId, {
            repoId: terms.repo,
            receipt,
          } satisfies DispatchReplay);
          return { ...changed, receipt };
        },
        { retryKey: message.payload.idempotencyKey },
      );
    },
  };
}
