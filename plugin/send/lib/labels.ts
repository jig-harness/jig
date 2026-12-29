/**
 * `drive`, `rearm`, `withdraw-rearm`, `hold` and `release`: a dispatch command label added to or
 * removed from a pull request (`dispatch/lib/requests.ts`), which the
 * dispatcher's tick reads (`dispatch/lib/labels.ts`). The repository's
 * `dispatch.labels` is read as the tick reads it, from the configuration
 * its default branch holds on the forge, so a repository with the labels
 * off is refused with the setting named, and the label carries the
 * repository's prefix.
 *
 * Checked before the write: `drive` only on an open pull request with no
 * drive ledger, no prior attempt holding the head and no `drive` label yet;
 * `rearm` on a held initial arm, or on a stopped drive (or a running one
 * whose driver this host shows gone, which no launch holds) with a known
 * local tree or safe replacement and no person's stop; `withdraw-rearm` only where a
 * request label remains; `hold` only where no `hold` label
 * is; `release` only where one is.
 */
import { checkedCoordinationListing } from "../../dispatch/lib/tick-comments.ts";
import { swallow } from "../../shared/errors.ts";
import { OVERLAY_RELPATH } from "../../shared/config-layers.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { commandLabel, type LabelConfig } from "../../dispatch/lib/labels.ts";
import { writeCommandLabel } from "../../dispatch/lib/requests.ts";
import { pendingRearm } from "../../dispatch/lib/actions/rearm-request.ts";
import {
  latestRearmBinding,
  type RearmStop,
  rearmableStop,
  writeRearmBinding,
} from "../../dispatch/lib/rearm-binding.ts";
import { recordRearmLockRead } from "../../dispatch/lib/rearm-lock-needs.ts";
import { convergedClass } from "../../dispatch/lib/sources/ledgers.ts";
import { readSection } from "../../dispatch/lib/section.ts";
import {
  armRecovery,
  baseHeadOf,
  type DriveReading,
  readDrive,
} from "../../ask/lib/drive.ts";
import { LIVENESS_READ_FAILED } from "../../skills/drive-pr/scripts/lib/status/probe-stop.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import {
  type PullDoc,
  readComments,
  readDefaultConfig,
  readPull,
} from "../../ask/lib/forge.ts";
import type { ClaimTarget } from "../../shared/records/forge-claims.ts";
import { snapshotFromListing } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { type AskContext, pullFor } from "../../ask/lib/station.ts";
import { NEXT_TICK, type Planned, refused, type TickReader } from "./plan.ts";
import type { LabelVerb } from "./verbs.ts";
import { openDrive } from "./open-drive.ts";
import { rearmTree } from "./rearm-tree.ts";

interface PullFacts {
  labels: string[];
  url: string;
  tree?: string | null;
  stop?: RearmStop;
  armHead?: string;
  /** The stop spent the drive's round budget (`MAX_ROUNDS`), which the re-arm extends. */
  budgetSpent?: boolean;
}

/** The repository's dispatch labels as the tick reads them, or why they cannot be told. */
async function labelConfig(
  ctx: AskContext,
): Promise<Outcome<LabelConfig, "refused">> {
  const where = `${OVERLAY_RELPATH} on ${ctx.address.repo}'s default branch`;
  const text = await readDefaultConfig(ctx.reading, ctx.address.repo);
  if (!text.ok)
    return refused(
      `whether ${ctx.address.repo} has its dispatch labels on cannot be told: ${where} did not read (${text.failure.reason})`,
    );
  const section = readSection(text.value, where);
  return section.ok
    ? ok(section.value.section.labels)
    : failed(
        "refused",
        `${where} does not read: ${section.failure.reason}`,
        section.failure.cause,
      );
}

/** The pull request's labels and link, checked for `verb`; or why it cannot take it. */
async function pullFacts(
  ctx: AskContext,
  verb: LabelVerb,
  dryRun: boolean,
): Promise<Outcome<PullFacts, "refused">> {
  const pr = ctx.address.key;
  if (verb !== "drive" && verb !== "rearm") {
    const pull = await pullFor(ctx);
    if (pull.absent) return refused(pull.answer.stateDetail);
    if (!pull.read)
      return refused(
        `pull request ${pr} did not read, so its labels are not known`,
      );
    return ok({ labels: pull.doc.labels, url: pull.doc.url });
  }
  return driveFacts(ctx, verb, dryRun);
}

/** The drive-specific state both arm commands require. */
async function driveFacts(
  ctx: AskContext,
  verb: LabelVerb,
  dryRun: boolean,
): Promise<Outcome<PullFacts, "refused">> {
  const pr = ctx.address.key;
  const d = await readDrive(ctx, "lock-only");
  const opened = openDrive(d, pr, "the tick arms a drive only on an open one");
  if (!opened.ok) return opened;
  const doc = opened.value;
  if (d.comments === null)
    return refused(
      `the comments of pull request ${pr} did not read, so whether it has a drive ledger is not known`,
    );
  if (typeof d.ledger === "string")
    return refused(
      `whether pull request ${pr} has a drive ledger cannot be told: ${d.ledger}`,
    );
  if (d.armHold?.kind === "unread") return refused(d.armHold.why);
  if (d.armHold?.kind === "armed") {
    if (verb === "drive") return refused(armRecovery(d.armHold.why, ctx.name));
    const fault = lockFault(d, ctx, d.ledger, dryRun);
    if (fault !== null) return refused(fault);
    if (d.records.some((r) => pendingRearm(r.record)))
      return refused(
        `pull request ${pr} still has a delivered rearm awaiting acknowledgment; let the tick finish removing its request label before sending another`,
      );
    return ok({ labels: doc.labels, url: doc.url, armHead: doc.head });
  }
  if (verb === "rearm") return rearmFacts(d, ctx, doc, dryRun);
  if (d.ledger !== null)
    return refused(
      `pull request ${pr} already has a drive ledger (${d.answer.state}): the drive label adopts only a pull request with none; a stopped drive is picked up by its re-arm (jig ask ${ctx.name} says what it waits on)`,
    );
  return ok({ labels: doc.labels, url: doc.url });
}

/** The stopped drive's local tree, after its eligibility is checked. */
async function rearmFacts(
  d: DriveReading,
  ctx: AskContext,
  doc: { labels: string[]; url: string },
  dryRun: boolean,
): Promise<Outcome<PullFacts, "refused">> {
  const { ledger, ledgerCommentId } = d;
  if (ledger === null || typeof ledger === "string" || ledgerCommentId === null)
    return refused(
      `pull request ${ctx.address.key} has no readable drive ledger to re-arm`,
    );
  // A successful local-lock read settles an earlier unreadable-lock notice
  // even when a later eligibility check refuses this rearm.
  if (!dryRun) {
    const unread = ctx.reading
      .sources()
      .records.find((source) => source.record === "drive-lock" && !source.read);
    if (unread === undefined) noteLockRead(ctx, ledger, null);
  }
  const fault = rearmFault(d, ctx, dryRun);
  if (fault !== null) return refused(fault);
  const tree = await rearmTree(d, ctx);
  if (!tree.ok) return tree;
  return ok({
    labels: doc.labels,
    url: doc.url,
    tree: tree.value,
    stop: { comment: ledgerCommentId, generation: ledger.generation },
    ...(ledger.driver.exit === DRIVE_EXIT.MAX_ROUNDS
      ? { budgetSpent: true }
      : {}),
  });
}

/** A stopped ledger's eligibility, before local tree selection. */
function rearmFault(
  d: DriveReading,
  ctx: AskContext,
  dryRun: boolean,
): string | null {
  const pr = ctx.address.key;
  const ledger = d.ledger;
  if (ledger === null || typeof ledger === "string")
    return `pull request ${pr} has no readable drive ledger to re-arm`;
  const stop = stopFault(d, ledger, pr);
  if (stop !== null) return stop;
  if (d.records.some((r) => pendingRearm(r.record)))
    return `pull request ${pr} still has a delivered rearm awaiting acknowledgment; let the tick finish removing its request label before sending another`;
  if (d.answer.holder !== "none")
    return `pull request ${pr}'s drive is still held on ${d.answer.holder.host}: rearm requires a stopped drive with no active launch`;
  if (ledger.driver.probe?.state === LIVENESS_READ_FAILED) {
    if (d.row?.clone !== ledger.driver.clone)
      return "rearm needs the retained pass to be rechecked in the original clone; send rearm there once the scan is clear";
    const pending = d.row.pendingPass;
    if (pending !== undefined && pending.fault !== null)
      return `the old pass has not been witnessed gone: ${pending.fault}; recheck the processes on the original host and rearm once the scan is clear`;
  }
  return lockFault(d, ctx, ledger, dryRun);
}

/** Why the ledger's stop is not one a re-arm takes; `null` when it is. A running ledger whose driver this host shows gone is a stop its driver could not record. */
function stopFault(d: DriveReading, ledger: Ledger, pr: string): string | null {
  const running = ledger.driver.state === "running";
  const died = running && d.presence?.gone === true;
  if (running && !died) return runningFault(d, pr);
  if (personStopped(ledger))
    return `pull request ${pr}'s drive was stopped by a person: rearm refuses a person's stop`;
  return died ? null : stoppedRearmFault(d, ledger, pr);
}

function stoppedRearmFault(
  d: DriveReading,
  ledger: Ledger,
  pr: string,
): string | null {
  if (ledger.driver.exit === DRIVE_EXIT.CONVERGED && d.pull !== null) {
    const { head, mergeable } = d.pull.doc;
    const classified = convergedClass(ledger, {
      head,
      mergeable,
      ...(d.base === undefined ? {} : { base: d.base }),
    });
    return rearmableStop(ledger, classified.class === "stale")
      ? null
      : `${classified.why}; rearm requires a stale converged drive`;
  }
  return rearmableStop(ledger)
    ? null
    : `pull request ${pr}'s drive has completed: rearm requires an eligible stop`;
}

/** Whether a person stopped the drive: a recorded stop, or one through its mailbox. */
function personStopped(ledger: Ledger): boolean {
  const { personStop, exit } = ledger.driver;
  return (
    personStop !== undefined ||
    exit === DRIVE_EXIT.MAILBOX_STOPPED ||
    exit === DRIVE_EXIT.MAILBOX_PAUSE_TIMEOUT
  );
}

/** Why a drive its ledger records running is not re-armed: a launch or lock holds it, or this host could not show its driver gone. */
function runningFault(d: DriveReading, pr: string): string {
  if (d.presence === null)
    return `pull request ${pr}'s drive is running: rearm takes a stopped drive`;
  return `pull request ${pr}'s drive is recorded running, and this host could not show its driver gone (${d.presence.why}): it may be dead, but rearm takes a stopped drive or one whose driver the host it ran on shows gone; send rearm there, or stop the drive first`;
}

/** An unreadable or possibly live local lock prevents a second launch. */
function lockFault(
  d: DriveReading,
  ctx: AskContext,
  ledger: Ledger | null,
  dryRun: boolean,
): string | null {
  const unread = ctx.reading
    .sources()
    .records.find((s) => s.record === "drive-lock" && !s.read);
  const reason =
    unread === undefined ? null : (unread.detail ?? "no reason given");
  const report =
    dryRun || ledger === null ? "" : noteLockRead(ctx, ledger, reason);
  if (reason !== null)
    return `the driver lock could not be read: ${reason}; rearm waits until its state is known${report}`;
  if (d.row !== null && d.row.lock !== "empty" && d.row.lock !== "stale")
    return `the local driver lock is ${d.row.lock}: rearm requires no live or uncertain lock`;
  return null;
}

/** Preserve the refusal even when this host cannot save its investigation need. */
function noteLockRead(
  ctx: AskContext,
  ledger: Ledger,
  reason: string | null,
): string {
  try {
    recordRearmLockRead(
      ctx.address.repo,
      Number(ctx.address.key),
      ledger.generation,
      ledger.driver.heartbeat,
      reason,
    );
    return reason === null ? "" : "; recorded a need for the local dispatcher";
  } catch (error) {
    if (reason === null)
      swallow(
        error,
        "rearm can proceed when it could not clear a prior lock-read need",
      );
    return `; could not save the dispatcher's lock-read need: ${error instanceof Error ? error.message : String(error)}`;
  }
}

const ACTS: Record<LabelVerb, string> = {
  drive:
    "which arms a drive on it where its dispatch file enables the rearm stage, and replaces the label with the drive's state label once the ledger exists",
  rearm:
    "which re-arms the stopped drive on an admitted account in a verified worktree, and consumes the request once launched",
  "withdraw-rearm": "which no longer sees a pending re-arm from this request",
  hold: "which keeps every stage off the pull request while the label is there",
  release: "which starts the stages the pull request wants again",
};

/** The tick reading a label: under the followup stage for a follow-up's, the rearm stage for a drive's. */
function tickReader(
  ctx: AskContext,
  verb: LabelVerb,
  armHead: string | undefined,
): TickReader {
  return {
    stage: ctx.address.station === "followup" ? "followup" : "rearm",
    reader: (tick) =>
      armHead === undefined
        ? `${tick}, ${ACTS[verb]}`
        : `${tick}, which attempts one fresh arm at head ${armHead} and consumes the request once launched`,
  };
}

/** The plan of a label verb, or why the pull request cannot take it. */
const COMMAND_FOR = {
  drive: "drive",
  rearm: "rearm",
  "withdraw-rearm": "rearm",
  hold: "hold",
  release: "hold",
} as const;

function labelUndo(name: string, verb: LabelVerb, label: string): string {
  if (verb === "rearm") return `jig send ${name} withdraw-rearm`;
  if (verb === "withdraw-rearm") return `jig send ${name} rearm`;
  if (verb === "drive")
    return `remove ${label} from the pull request until the tick has armed the drive`;
  return `jig send ${name} ${verb === "release" ? "hold" : "release"}`;
}

function treeNotice(tree: string | null | undefined): string | null {
  if (tree === null)
    return "The dispatcher will check the original clone and open a fresh worktree at the pull request head if the old tree is gone.";
  return tree === undefined
    ? null
    : `The drive will use the existing worktree ${tree}. Account admission and the tree are checked again by the tick before launch.`;
}

/** What a re-arm tells the person: the tree it uses and, after a spent round budget, the budget it grants. */
function rearmNotice(facts: PullFacts): string | null {
  const tree = treeNotice(facts.tree);
  if (facts.budgetSpent !== true) return tree;
  const budget =
    "The drive stopped on its round budget (MAX_ROUNDS): the re-armed drive is granted one more round budget, drive.max_rounds more heads counting the one it resumes on, and stops on MAX_ROUNDS again if it spends them without converging.";
  return tree === null ? budget : `${tree} ${budget}`;
}

/**
 * Whether a re-read ledger is still one a re-arm may bind: an eligible stop,
 * or still running with no person's stop, the driver this host showed gone
 * not yet replaced. The tick binds the request only while this host still
 * shows that driver gone (`rearmStopOf`).
 */
async function rearmTarget(
  ledger: Ledger,
  ctx: AskContext,
  pull: PullDoc,
): Promise<boolean> {
  const { state, exit, personStop } = ledger.driver;
  if (exit === DRIVE_EXIT.CONVERGED) {
    const base = await baseHeadOf(ctx, ledger, pull);
    return rearmableStop(
      ledger,
      convergedClass(ledger, {
        head: pull.head,
        mergeable: pull.mergeable,
        ...(base === undefined ? {} : { base }),
      }).class === "stale",
    );
  }
  return (
    rearmableStop(ledger) || (state === "running" && personStop === undefined)
  );
}

/** Re-read the forge immediately before changing a re-arm request. */
async function rearmWriteFault(
  ctx: AskContext,
  target: ClaimTarget,
  label: string,
  stop: RearmStop | undefined,
  armHead: string | undefined,
  requestId: number | undefined,
): Promise<Outcome<void, "refused">> {
  const [pull, comments] = await Promise.all([
    readPull(ctx.reading, target.repo, target.number),
    readComments(ctx.reading, target.repo, target.number),
  ]);
  if (!pull.ok)
    return failed(
      "refused",
      `the pull request could not be read again: ${pull.failure.reason}`,
      pull.failure.cause,
    );
  if (!comments.ok)
    return failed(
      "refused",
      `the rearm request could not be read again: ${comments.failure.reason}`,
      comments.failure.cause,
    );
  const checked = checkedCoordinationListing(
    target.repo,
    target.number,
    comments.value,
  );
  if (!checked.ok) return refused(checked.failure.reason);
  const carries = pull.value.labels.includes(label);
  if (stop === undefined && armHead === undefined) {
    const newest = latestRearmBinding(target, ctx.login, comments.value, label);
    return carries && newest?.id === requestId
      ? ok(undefined)
      : refused(
          "the pending rearm request changed before it could be withdrawn",
        );
  }
  const { canonical, malformed } = snapshotFromListing(
    comments.value,
    ctx.login,
  );
  const stillMatches =
    armHead !== undefined
      ? pull.value.head === armHead &&
        canonical === null &&
        malformed.length === 0
      : canonical?.comment.id === stop?.comment &&
        canonical?.parsed.kind === "ledger" &&
        canonical.parsed.ledger.generation === stop?.generation &&
        (await rearmTarget(canonical.parsed.ledger, ctx, pull.value));
  return !carries && pull.value.state === "OPEN" && stillMatches
    ? ok(undefined)
    : refused(
        "the pull request, drive stop or pending rearm request changed before the request could be sent",
      );
}

/** The id of the rearm request record the label now stands on; `undefined` when none binds it. */
async function currentRequestId(
  ctx: AskContext,
  target: { repo: string; number: number },
  label: string,
): Promise<Outcome<number | undefined, "refused">> {
  const comments = await readComments(ctx.reading, target.repo, target.number);
  if (!comments.ok) return failed("refused", comments.failure.reason);
  const checked = checkedCoordinationListing(
    target.repo,
    target.number,
    comments.value,
  );
  if (!checked.ok) return failed("refused", checked.failure.reason);
  return ok(latestRearmBinding(target, ctx.login, checked.value, label)?.id);
}

/** Why a withdrawal's record, already written, may not be followed by removing the label; `null` when it may. */
async function withdrawUnsent(
  ctx: AskContext,
  target: { repo: string; number: number },
  label: string,
  requestId: number | undefined,
): Promise<string | null> {
  const current = await currentRequestId(ctx, target, label);
  if (!current.ok) return current.failure.reason;
  return current.value === requestId
    ? null
    : "the label is now held by a different rearm request";
}

/** Why a label write does not fit the pull request's labels now; `null` when it does. */
function labelStateFault(
  verb: LabelVerb,
  pr: number,
  label: string,
  carries: boolean,
): string | null {
  const add = verb !== "release" && verb !== "withdraw-rearm";
  if (add && carries) return `pull request ${pr} already carries ${label}`;
  if (add || carries) return null;
  return `pull request ${pr} carries no ${label}: there is no ${verb === "release" ? "hold to release" : "rearm request to withdraw"}`;
}

/** Writes the rearm request record before its label; `unsent` says why a withdrawal must not go on to remove the label. */
async function bindRearm(
  ctx: AskContext,
  target: { repo: string; number: number },
  label: string,
  verb: LabelVerb,
  stop: RearmStop | undefined,
  armHead: string | undefined,
  requestId: number | undefined,
): Promise<Outcome<{ url: string | null; unsent?: string }, "refused">> {
  const fault = await rearmWriteFault(
    ctx,
    target,
    label,
    stop,
    armHead,
    requestId,
  );
  if (!fault.ok) return fault;
  const bound = await writeRearmBinding(
    target,
    ctx.login,
    label,
    stop ?? null,
    {
      ...(requestId === undefined ? {} : { requestId }),
      ...(armHead === undefined ? {} : { armHead }),
    },
  );
  if (!bound.ok) return bound;
  if (verb !== "withdraw-rearm" || bound.value === null)
    return ok({ url: bound.value });
  const unsent = await withdrawUnsent(ctx, target, label, requestId);
  return ok(
    unsent === null ? { url: bound.value } : { url: bound.value, unsent },
  );
}

export async function planLabel(
  ctx: AskContext,
  verb: LabelVerb,
  writesAs: string,
  dryRun: boolean,
): Promise<Planned> {
  const config = await labelConfig(ctx);
  if (!config.ok) return config;
  if (!config.value.enabled)
    return refused(
      `${verb} writes a dispatch label, and ${ctx.address.repo} has them off: dispatch.labels.enabled is not true in ${OVERLAY_RELPATH} on its default branch`,
    );
  const label = commandLabel(config.value, COMMAND_FOR[verb]);
  const facts = await pullFacts(ctx, verb, dryRun);
  if (!facts.ok) return facts;
  const pr = Number(ctx.address.key);
  const carries = facts.value.labels.includes(label);
  const add = verb !== "release" && verb !== "withdraw-rearm";
  const stateFault = labelStateFault(verb, pr, label, carries);
  if (stateFault !== null) return refused(stateFault);
  const { url, stop, armHead } = facts.value;
  const target = { repo: ctx.address.repo, number: pr };
  const tick = tickReader(ctx, verb, armHead);
  const rearm = verb === "rearm" || verb === "withdraw-rearm";
  let requestId: number | undefined;
  if (verb === "withdraw-rearm") {
    const current = await currentRequestId(ctx, target, label);
    if (!current.ok) return refused(current.failure.reason);
    requestId = current.value;
  }
  const binding = rearm
    ? " and a rearm request record on the pull request"
    : "";
  return ok({
    address: ctx.name,
    repo: ctx.address.repo,
    verb,
    writesAs,
    record: `the label ${label}, ${add ? "added to" : "removed from"} pull request ${pr}${binding}`,
    where: url,
    reader: tick.reader(NEXT_TICK),
    tick,
    undo: labelUndo(ctx.name, verb, label),
    notice: rearmNotice(facts.value),
    write: async () => {
      let boundUrl: string | null = null;
      if (rearm) {
        const bound = await bindRearm(
          ctx,
          target,
          label,
          verb,
          stop,
          armHead,
          requestId,
        );
        if (!bound.ok) return bound;
        boundUrl = bound.value.url;
        if (bound.value.unsent !== undefined)
          return ok({ sent: boundUrl as string, unsent: bound.value.unsent });
      }
      const wrote = await writeCommandLabel(ctx.address.repo, pr, label, add);
      if (wrote.ok) return ok(url);
      return boundUrl === null
        ? wrote
        : ok({ sent: boundUrl, unsent: wrote.failure.reason });
    },
  });
}
