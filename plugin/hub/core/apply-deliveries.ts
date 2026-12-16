/**
 * Apply admitted webhook bodies in their partition. A delivery's copy and
 * its applied marker are one transaction. A target whose payload cannot
 * supply the needed fact is marked for the reconciliation job.
 */
import { ok, type Outcome } from "../../shared/outcome.ts";
import type { ChangeKind } from "./change-kinds.ts";
import { readJobProgress, runJob } from "./jobs.ts";
import { DIRECTORY_PARTITION, parsePartition } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { JobHandler } from "./scheduling.ts";
import { METRIC } from "./signals.ts";
import type { UnitContext } from "./unit.ts";
import {
  githubReadHint,
  linearSubject,
  type Payload,
  parsePayload,
} from "./webhook-payload.ts";
import { MARKED_JOB } from "./world-marked.ts";
import { APPLY_JOB } from "./webhooks.ts";
import {
  checkFact,
  commentFact,
  githubIssueWrite,
  linearWrite,
  pullWrite,
  record,
  reviewCommentFact,
  reviewFact,
  sourceVersion,
  statusFact,
} from "./world-facts.ts";
import {
  DRIVE_ACTIVITY_OBSERVED,
  type FactWrite,
  githubIssueTarget,
  issueTarget,
  markByHead,
  pullsByHead,
  readUnapplied,
  readWorldTargets,
  type TargetWrite,
  type UnappliedDelivery,
  writeWorld,
} from "./world-operations.ts";
import { MOST } from "../storage/world-write.ts";

const BODY_BATCH = 16;
const PARTITION_BATCH = 50;
const JOB_TIMEOUT_MS = 30_000;

type ListPartitions = (
  context: UnitContext,
  after: string,
) => Outcome<readonly string[]>;

/**
 * The kinds a delivery moves when it names a pull request but carries no
 * fact the copy can place (a comment whose body did not parse), or one the
 * copy does not hold for that pull request (a review comment when
 * `reviewCommentsHeld` is not true), so no read would find them.
 */
const UNKEPT: Readonly<Record<string, readonly ChangeKind[]>> = {
  issue_comment: ["comments"],
  pull_request_review_comment: ["reviews"],
};

const markPull = (target: string, event = ""): TargetWrite => ({
  target,
  kind: "pull",
  facts: [],
  mark: true,
  ...(Object.hasOwn(UNKEPT, event) ? { moved: UNKEPT[event] } : {}),
});

const pullUpdate = (
  target: string,
  fact: FactWrite,
  head: string | null,
): TargetWrite => ({
  target,
  kind: "pull",
  facts: [fact],
  ...(head === null ? {} : { forHead: head }),
});

function applyLinear(delivery: UnappliedDelivery): TargetWrite[] {
  // Admission already purged the former content of a departed issue.
  if (delivery.issue === null || delivery.departure) return [];
  if (delivery.body === null && !delivery.reread) return [];
  const target = issueTarget(delivery.issue);
  const payload = delivery.body === null ? null : parsePayload(delivery.body);
  const data = record(payload?.data);
  const team = payload === null ? null : linearSubject(payload).team;
  const write =
    payload?.type === "Issue" && team !== null && data !== null
      ? linearWrite(target, { ...data, team: { key: team } }, [team])
      : null;
  // The payload carries the issue's own facts but not its queue row (its
  // relations with their states, its parent, its labels' and children's
  // reads), so the issue is read too.
  return [{ ...(write ?? { target, kind: "linear", facts: [] }), mark: true }];
}

/** The root comment database id a `pull_request_review_thread` payload names; undefined when the payload carries no `comments` array. */
function threadPayloadRoot(
  thread: Record<string, unknown>,
): number | null | undefined {
  if (!Array.isArray(thread.comments)) return undefined;
  if (thread.comments.length === 0) return null;
  const id = record(thread.comments[0])?.id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0
    ? id
    : undefined;
}

function threadFact(payload: Payload): FactWrite | null {
  const thread = record(payload.thread);
  const id = thread?.node_id;
  const version = sourceVersion(thread?.updated_at);
  if (typeof id !== "string" || id === "" || version === null) return null;
  if (payload.action !== "resolved" && payload.action !== "unresolved")
    return null;
  const root = thread === null ? undefined : threadPayloadRoot(thread);
  return {
    fact: `thread:${id}`,
    value: {
      resolved: payload.action === "resolved",
      ...(root === undefined ? {} : { rootCommentId: root }),
    },
    version,
  };
}

function pullFact(
  event: string,
  payload: Payload,
  receivedAt: number,
): FactWrite | null {
  switch (event) {
    case "issue_comment":
      return commentFact(
        payload.comment,
        payload.action === "deleted" ? receivedAt : undefined,
      );
    case "pull_request_review_comment":
      return reviewCommentFact(
        payload.comment,
        payload.action === "deleted" ? receivedAt : undefined,
      );
    case "check_run":
      return checkFact(payload.check_run);
    case "status":
      return statusFact(payload);
    case "pull_request_review":
      return reviewFact(payload.review);
    case "pull_request_review_thread":
      return threadFact(payload);
    default:
      return null;
  }
}

/** Events about world facts when no supported payload fact can be placed. */
const PULL_EVENTS = new Set([
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "check_run",
  "check_suite",
  "status",
]);

const ISSUE_EVENTS = new Set(["issues", "issue_comment"]);

function payloadPullWrite(
  target: string,
  event: string,
  payload: Payload | null,
): TargetWrite | null {
  if (payload === null || (event !== "pull_request" && event !== "issues"))
    return null;
  const write = pullWrite(target, payload.pull_request ?? payload.issue);
  return write !== null && write.facts.length > 0
    ? {
        ...write,
        markOnHeadChange:
          payload.action === "synchronize" ? "discovered" : "known",
      }
    : null;
}

function addressedPulls(
  pulls: readonly string[],
  event: string,
  payload: Payload | null,
  fact: FactWrite | null,
  head: string | null,
): readonly TargetWrite[] {
  const first = pulls[0];
  if (first === undefined) return [];
  const write = payloadPullWrite(first, event, payload);
  if (write !== null) return [write];
  return fact === null
    ? pulls.map((target) => markPull(target, event))
    : pulls.map((target) => pullUpdate(target, fact, head));
}

/** Resolve a delivery addressed by commit; null asks for repository discovery. */
async function addressedHead(
  ports: HubPorts,
  context: UnitContext,
  partition: string,
  head: string,
  fact: FactWrite | null,
  now: number,
): Promise<Outcome<readonly TargetWrite[] | null>> {
  if (fact === null) {
    const marked = await ports.storage.run(context, partition, markByHead, {
      head,
      now,
    });
    return marked.ok ? ok(marked.value.marked.length > 0 ? [] : null) : marked;
  }
  const matched = await ports.storage.run(context, partition, pullsByHead, {
    head,
  });
  if (!matched.ok) return matched;
  const targets = matched.value.targets;
  return ok(
    targets.length > 0
      ? targets.map((target) => pullUpdate(target, fact, head))
      : null,
  );
}

function deliveredPullFacts(delivery: UnappliedDelivery) {
  const { event, body } = delivery;
  const payload = body === null ? null : parsePayload(body);
  const hint =
    delivery.hint ?? (payload === null ? null : githubReadHint(payload, event));
  return {
    payload,
    pulls: hint?.pulls.map((number) => `pull:${number}`) ?? [],
    fact:
      payload === null ? null : pullFact(event, payload, delivery.receivedAt),
    head: hint?.head ?? null,
    receivedAt: delivery.receivedAt,
  };
}

/** The version a delivery's facts carry: the later of the delivery and the issue's own. */
function deliveryVersion(
  delivery: UnappliedDelivery,
  issue: Record<string, unknown>,
): number {
  return Math.max(delivery.receivedAt, sourceVersion(issue.updated_at) ?? 0);
}

/** Whether the repository's assigned-issues refresh does not cover this issue. */
function outsideAssignedRefresh(issue: Record<string, unknown>): boolean {
  return (
    issue.state !== "open" ||
    !(Array.isArray(issue.assignees) && issue.assignees.length > 0)
  );
}

/**
 * An `issues` delivery about an issue that is not a pull request: its
 * facts as a queue item, or a mark for a read when they do not place;
 * null for any other delivery. A transferred issue is closed here as of
 * the delivery: GitHub answers its old address with the issue in the
 * repository it moved to, so a read could not find it gone.
 */
function githubIssueDelivery(delivery: UnappliedDelivery): TargetWrite | null {
  if (delivery.event !== "issues" || delivery.body === null) return null;
  const payload = parsePayload(delivery.body);
  const issue = record(payload?.issue);
  const number = issue?.number;
  if (
    issue === null ||
    record(issue.pull_request) !== null ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return null;
  const target = githubIssueTarget(number);
  const version = deliveryVersion(delivery, issue);
  if (payload?.action === "transferred")
    return {
      target,
      kind: "issue",
      facts: [{ fact: "state", value: "closed", version }],
      open: { value: false, version },
    };
  // A deleted issue is read again, which finds it gone. A closed or
  // unassigned issue is not covered by the repository's `HubWorldAssignedIssues`
  // refresh, so mark it directly to keep its GraphQL `dispatchRow` current.
  const write =
    payload?.action === "deleted" ? null : githubIssueWrite(target, issue);
  if (write === null)
    return {
      target,
      kind: "issue",
      facts: [],
      mark: true,
    };
  return outsideAssignedRefresh(issue) ? { ...write, mark: true } : write;
}

/**
 * A conversation comment's writes to the pull requests it names. A pull
 * request whose copy holds none of its comments (`commentsHeld` false)
 * takes no comment fact, only the move of its comments.
 */
async function commentWrites(
  ports: HubPorts,
  context: UnitContext,
  partition: string,
  pulls: readonly string[],
  fact: FactWrite | null,
  head: string | null,
  receivedAt: number,
): Promise<Outcome<readonly TargetWrite[]>> {
  const held = await ports.storage.run(context, partition, readWorldTargets, {
    targets: pulls,
  });
  if (!held.ok) return held;
  const unheld = new Set(
    held.value
      .filter((target) => target.facts.commentsHeld?.value === false)
      .map((target) => target.target),
  );
  return ok(
    pulls.map((target): TargetWrite => {
      // A comment can be created later in the same GitHub second as a
      // completed assessment. Its source timestamp then cannot supersede
      // the assessment. Reserve the next millisecond for delivery receipt
      // order, so an equal-time assessment also cannot hide the comment.
      const observed: FactWrite = {
        fact: DRIVE_ACTIVITY_OBSERVED,
        value: true,
        version: receivedAt + 1,
      };
      if (unheld.has(target))
        return {
          target,
          kind: "pull",
          facts: [observed],
          moved: ["comments"],
        };
      return {
        target,
        kind: "pull",
        facts: fact === null ? [observed] : [fact, observed],
        ...(fact === null ? { mark: true, moved: ["comments"] } : {}),
        ...(head === null ? {} : { forHead: head }),
      };
    }),
  );
}

/**
 * A review comment's writes to the pull requests it names. A pull request
 * whose copy holds its review comments (`reviewCommentsHeld` true) takes the
 * comment fact directly: replies and edits need no read, while a new root
 * comment (whose thread node id is not in the payload) or a deletion also
 * marks the pull for reconciliation. Any other pull request keeps no partial
 * review comments and marks as before.
 */
async function reviewCommentWrites(
  ports: HubPorts,
  context: UnitContext,
  partition: string,
  pulls: readonly string[],
  payload: Payload | null,
  fact: FactWrite | null,
  head: string | null,
  observedAt: number,
): Promise<Outcome<readonly TargetWrite[]>> {
  const held = await ports.storage.run(context, partition, readWorldTargets, {
    targets: pulls,
  });
  if (!held.ok) return held;
  const kept = new Map(
    held.value
      .filter((target) => target.facts.reviewCommentsHeld?.value === true)
      .map((target) => [target.target, target]),
  );
  const action = payload?.action;
  const isReplyOrEdit =
    fact !== null &&
    (action === "edited" ||
      (action === "created" && record(fact.value)?.inReplyToId !== null));
  return ok(
    pulls.map((target): TargetWrite => {
      const existing = kept.get(target);
      if (
        existing === undefined ||
        fact === null ||
        (!Object.hasOwn(existing.facts, fact.fact) &&
          Object.keys(existing.facts).length >= MOST)
      )
        return existing !== undefined && fact !== null
          ? {
              ...markPull(target, "pull_request_review_comment"),
              facts: [
                {
                  fact: "reviewCommentsHeld",
                  value: false,
                  // The delivery is evidence we observed after the snapshot
                  // that supplied the held marker, regardless of GitHub's
                  // source timestamp. Ordering by receipt keeps that snapshot
                  // from restoring a complete marker over this invalidation.
                  version: observedAt,
                },
              ],
            }
          : markPull(target, "pull_request_review_comment");
      return {
        target,
        kind: "pull",
        facts: [fact],
        ...(isReplyOrEdit ? {} : { mark: true }),
        ...(head === null ? {} : { forHead: head }),
      };
    }),
  );
}

/**
 * A review thread's resolved/unresolved write: preserves a previously held
 * `rootCommentId` when the webhook payload omits `thread.comments`.
 */
async function threadWrites(
  ports: HubPorts,
  context: UnitContext,
  partition: string,
  pulls: readonly string[],
  fact: FactWrite | null,
  head: string | null,
): Promise<Outcome<readonly TargetWrite[]>> {
  if (fact === null)
    return ok(
      pulls.map((target) => markPull(target, "pull_request_review_thread")),
    );
  const value = record(fact.value);
  if (value !== null && "rootCommentId" in value)
    return ok(pulls.map((target) => pullUpdate(target, fact, head)));
  const held = await ports.storage.run(context, partition, readWorldTargets, {
    targets: pulls,
  });
  if (!held.ok) return held;
  const byTarget = new Map(held.value.map((target) => [target.target, target]));
  return ok(
    pulls.map((target): TargetWrite => {
      const prior = record(byTarget.get(target)?.facts[fact.fact]?.value);
      const root = prior?.rootCommentId;
      const withRoot =
        value !== null &&
        (root === null ||
          (typeof root === "number" && Number.isSafeInteger(root) && root > 0))
          ? { ...fact, value: { ...value, rootCommentId: root } }
          : fact;
      return pullUpdate(target, withRoot, head);
    }),
  );
}

/** A delivery's writes to the pull requests it names. */
function pullDeliveryWrites(
  ports: HubPorts,
  context: UnitContext,
  partition: string,
  event: string,
  delivered: ReturnType<typeof deliveredPullFacts>,
  observedAt: number,
): Promise<Outcome<readonly TargetWrite[]>> | Outcome<readonly TargetWrite[]> {
  const { payload, pulls, fact, head, receivedAt } = delivered;
  if (event === "issue_comment")
    return commentWrites(
      ports,
      context,
      partition,
      pulls,
      fact,
      head,
      receivedAt,
    );
  if (event === "pull_request_review_comment")
    return reviewCommentWrites(
      ports,
      context,
      partition,
      pulls,
      payload,
      fact,
      head,
      observedAt,
    );
  if (event === "pull_request_review_thread")
    return threadWrites(ports, context, partition, pulls, fact, head);
  return ok(addressedPulls(pulls, event, payload, fact, head));
}

async function applyGitHub(
  ports: HubPorts,
  context: UnitContext,
  partition: string,
  delivery: UnappliedDelivery,
  now: number,
): Promise<Outcome<readonly TargetWrite[]>> {
  const { event, reread } = delivery;
  const issueEvent = ISSUE_EVENTS.has(event);
  if (!reread && !issueEvent && !PULL_EVENTS.has(event)) return ok([]);
  const delivered = deliveredPullFacts(delivery);
  const { fact, head } = delivered;
  if (delivered.pulls.length > 0)
    return pullDeliveryWrites(ports, context, partition, event, delivered, now);
  if (issueEvent && !reread) return ok([]);
  const location = parsePartition(partition);
  if (!location.ok || location.value.kind !== "repository") return ok([]);
  if (head !== null) {
    const addressed = await addressedHead(
      ports,
      context,
      partition,
      head,
      fact,
      now,
    );
    if (!addressed.ok) return addressed;
    if (addressed.value !== null) return ok(addressed.value);
  }
  // Existing id-only rows may have no routing hint. A repository refresh
  // rediscovers the open pull requests even when their heads are unknown.
  return ok([{ target: "repo", kind: "repo", facts: [], mark: true }]);
}

/** The pull request actions that move a repository's listings: its open pull requests and its recent merges. */
const LISTING_ACTIONS: ReadonlySet<unknown> = new Set([
  "opened",
  "closed",
  "reopened",
]);

/** Whether a GitHub delivery moves the repository's own listings, which its read keeps; a pull request delivery whose body is not kept may, its action unknown. */
function movesListings(delivery: UnappliedDelivery): boolean {
  if (delivery.event === "issues") return true;
  if (delivery.event !== "pull_request") return false;
  if (delivery.body === null) return true;
  return LISTING_ACTIONS.has(parsePayload(delivery.body)?.action);
}

function observeHeldBodyBytes(
  ports: HubPorts,
  context: UnitContext,
  partition: string,
  source: string,
  heldBodyBytes: number | undefined,
): void {
  if (source !== "github" || heldBodyBytes === undefined) return;
  ports.observability.metric(context, {
    name: METRIC.webhookHeldBodyBytes,
    value: heldBodyBytes,
    at: ports.clock.now(),
    labels: { source, partition },
  });
}

/** The time from a delivery's admission to its copy, once applied. */
function observeApplied(
  ports: HubPorts,
  context: UnitContext,
  delivery: UnappliedDelivery,
): void {
  const at = ports.clock.now();
  ports.observability.metric(context, {
    name: METRIC.webhookApplyLagMs,
    value: Math.max(0, at - delivery.receivedAt),
    at,
    labels: { source: delivery.source },
  });
}

/**
 * Deliveries per target one page's writes reached: several deliveries for
 * one target coalesce into its one copy and, when it is marked, one read.
 * A delivery that reaches several targets counts once per target it
 * reached, so a page whose deliveries each reach two targets reports one
 * delivery per target, not half of one.
 */
function observeCoalesced(
  ports: HubPorts,
  context: UnitContext,
  applied: readonly { source: string; targets: readonly string[] }[],
): void {
  for (const source of new Set(applied.map((one) => one.source))) {
    const mine = applied.filter((one) => one.source === source);
    const targets = new Set(mine.flatMap((one) => one.targets));
    const reaching = mine.reduce((total, one) => total + one.targets.length, 0);
    if (targets.size === 0) continue;
    ports.observability.metric(context, {
      name: METRIC.webhookCoalesced,
      value: reaching / targets.size,
      at: ports.clock.now(),
      labels: { source },
    });
  }
}

/** Applies one delivery; the targets its writes reached. */
async function applyOne(
  ports: HubPorts,
  context: UnitContext,
  partition: string,
  delivery: UnappliedDelivery,
): Promise<Outcome<readonly string[]>> {
  const now = ports.clock.now();
  // Older admissions used GitHub's display spelling. Write the canonical
  // copy first, then acknowledge the original row if its partition differs.
  const world =
    delivery.source === "github" ? partition.toLowerCase() : partition;
  const issue =
    delivery.source === "github" ? githubIssueDelivery(delivery) : null;
  const writes =
    delivery.source === "linear"
      ? ok(applyLinear(delivery))
      : issue !== null
        ? ok([issue])
        : await applyGitHub(ports, context, world, delivery, now);
  if (!writes.ok) return writes;
  // Issue deliveries can change the open-issue inventory, and a pull
  // request opened, closed or reopened the open pull requests and the
  // recent merges. Mark the inventory in the same transaction so the
  // authoritative refresh follows the event rather than waiting for the
  // hourly sweep.
  const inventoryWrite =
    delivery.source === "github" && movesListings(delivery)
      ? [{ target: "repo", kind: "repo" as const, facts: [], mark: true }]
      : [];
  const applied = [
    { source: delivery.source, deliveryId: delivery.deliveryId },
  ];
  const saved = await ports.storage.run(context, world, writeWorld, {
    writes: [...writes.value, ...inventoryWrite],
    now,
    read: null,
    applied: world === partition ? applied : [],
  });
  if (!saved.ok) return saved;
  const targets = writes.value.map((write) => `${world}/${write.target}`);
  if (world === partition) {
    // The same transaction acknowledged the delivery, so its lag is final.
    observeApplied(ports, context, delivery);
    observeHeldBodyBytes(
      ports,
      context,
      partition,
      delivery.source,
      saved.value.heldBodyBytes,
    );
    return ok(targets);
  }
  // The original row is still pending here: its apply lag is sampled only
  // once the transaction that acknowledges it has succeeded, so a delivery
  // the retry picks up again is not counted as applied twice.
  const acknowledged = await ports.storage.run(context, partition, writeWorld, {
    writes: [],
    now,
    read: null,
    applied,
  });
  if (!acknowledged.ok) return acknowledged;
  observeApplied(ports, context, delivery);
  observeHeldBodyBytes(
    ports,
    context,
    partition,
    delivery.source,
    acknowledged.value.heldBodyBytes,
  );
  return ok(targets);
}

/** Matches `READ_DELAY_MS` in `world-write.ts` so marked reads run promptly without 2s polling. */
const MARKED_WAKE_DELAY_MS = 10_000;

/** One bounded page from a partition, applied in receipt order. */
async function applyPage(
  ports: HubPorts,
  context: UnitContext,
  partition: string,
): Promise<Outcome<boolean>> {
  let touched = false;
  for (let page = 0; page < 32; page++) {
    const pending = await ports.storage.run(context, partition, readUnapplied, {
      limit: BODY_BATCH,
    });
    if (!pending.ok) return pending;
    const applied: { source: string; targets: readonly string[] }[] = [];
    for (const delivery of pending.value) {
      const result = await applyOne(ports, context, partition, delivery);
      if (!result.ok) {
        // Deliveries whose transactions committed before this failure are
        // still counted: the page's sample covers its committed portion.
        observeCoalesced(ports, context, applied);
        return result;
      }
      if (result.value.length > 0) touched = true;
      applied.push({ source: delivery.source, targets: result.value });
    }
    observeCoalesced(ports, context, applied);
    if (pending.value.length < BODY_BATCH) break;
  }
  return ok(touched);
}

/** Run under one lease so deliveries for one partition cannot apply concurrently. */
export function applyHandler(
  ports: HubPorts,
  listPartitions: ListPartitions,
): JobHandler {
  return async (context) => {
    const held = await readJobProgress<string>(
      ports,
      context,
      DIRECTORY_PARTITION,
      APPLY_JOB,
    );
    if (!held.ok) return held;
    if (held.value === null) {
      const initial = listPartitions(context, "");
      if (!initial.ok) return initial;
      if (initial.value.length === 0) return ok(undefined);
    }
    let markedTargets = false;
    const ran = await runJob<string, string>(
      ports,
      {
        job: APPLY_JOB,
        partition: DIRECTORY_PARTITION,
        timeoutMs: JOB_TIMEOUT_MS,
        leaseMs: JOB_TIMEOUT_MS,
        stop: context.signal,
      },
      async (unit, cursor) => {
        const partitions = listPartitions(unit, cursor ?? "");
        if (!partitions.ok) return partitions;
        for (const partition of partitions.value) {
          const applied = await applyPage(ports, unit, partition);
          if (!applied.ok) return applied;
          if (applied.value) markedTargets = true;
        }
        const last = partitions.value.at(-1);
        return ok({
          progress: last ?? "",
          done: partitions.value.length < PARTITION_BATCH,
        });
      },
    );
    if (ran.ok && markedTargets)
      void ports.scheduling.wakeAfter?.(
        context,
        MARKED_JOB,
        MARKED_WAKE_DELAY_MS,
      );
    return ran.ok ? ok(undefined) : ran;
  };
}

/** The upper bound on the adapter's partition listing for one job step. */
export const APPLY_PARTITION_BATCH = PARTITION_BATCH;
