/** A steward can propose one extra follow-up. The owner tick checks and releases its failed marker. */
import { verifyGitHubListing } from "../../shared/trusted-authors.ts";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  DEFAULT_LABELS,
  labelName,
} from "../../shared/pr-labels/projection.ts";
import { listCommentsKept } from "../../shared/records/comment-pages.ts";
import { readClaim } from "../../shared/records/forge-claims.ts";
import { FOLLOWUP_CLAIM } from "../../shared/records/launch-claims.ts";
import type { ClaimSays, SharedMedium } from "../../shared/records/shared.ts";
import { openSharedRecords } from "../../shared/records/shared-factory.ts";
import { currentMs } from "../../shared/time.ts";
import { readOutcomes } from "./followup-outcomes.ts";
import { commentOnPull } from "./forge.ts";
import { ghJson } from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import { holdingAgain } from "./holding.ts";
import { holds, readLaunches } from "./launches.ts";
import { stateDb } from "./state.ts";
import { boundAt } from "./sources/bounded.ts";
import { OWNER_EFFECT_MS, OWNER_WAIT } from "./owner-effects.ts";
import {
  type KeptStewardRecord,
  replaceStewardEffect,
  type StewardDigest,
  type StewardRecord,
  takeStewardRecord,
} from "./steward.ts";
import type { ApplyState } from "./actions/launch.ts";
import { timeLeftMs } from "./actions/launch-deadline.ts";
import { needFacts } from "./steward-backlog.ts";
import { takeStewardForgeReads } from "./steward-evidence.ts";
import { transientToolFailure } from "./steward-recovery-failure.ts";
import { stewardRemitAllows } from "./steward-redrive.ts";
import { readSessions, type RepoObservation } from "./tick-observe.ts";
import type { Action } from "./types.ts";

type Retry = Extract<StewardRecord, { kind: "retry-followup" }>;
type Checked<T> = Outcome<T, "unreadable" | "refused">;
const AUDIT = "retry-followup-audit";
const RELEASING = "retry-followup-release:";
const RELEASED = "retry-followup-released";
const NEED = "retry-followup-need";
const CAP = "retry-followup-cap";
const WEEK_MS = 7 * 86_400_000;
const WEEKLY_CAP = 3;
// Each listing revalidates up to three pages of 100 comments, with no fallback.
const COMMENT_PAGES = 3;

const refuse = (reason: string) => failed("refused", reason);

export function replayRetryFollowup(kept: KeptStewardRecord): boolean {
  return (
    kept.value.kind === "retry-followup" &&
    (kept.effect === AUDIT ||
      releasing(kept.effect) !== null ||
      kept.effect === NEED)
  );
}

function releasing(effect: string | null): number | null {
  if (effect === null || !effect.startsWith(RELEASING)) return null;
  const marker = Number(effect.slice(RELEASING.length));
  return Number.isSafeInteger(marker) && marker > 0 ? marker : null;
}

function releaseEffect(marker: number): string {
  return `${RELEASING}${marker}`;
}

interface PullFacts {
  merged: boolean;
  labels: string[];
}

async function readPull(
  repo: string,
  pr: number,
  timeoutSec: number,
): Promise<Checked<PullFacts>> {
  const view = await ghJson(
    ["api", `repos/${repo}/pulls/${pr}`],
    "the follow-up pull request",
    undefined,
    timeoutSec,
    repo,
  );
  if (!view.ok) return view;
  const pull = view.value;
  if (
    !isRecord(pull) ||
    pull.number !== pr ||
    typeof pull.merged !== "boolean" ||
    !Array.isArray(pull.labels)
  )
    return failed(
      "unreadable",
      "the pull request's merge and labels did not read",
    );
  const labels = pull.labels.map((label: unknown) =>
    isRecord(label) && typeof label.name === "string" ? label.name : null,
  );
  if (labels.some((name) => name === null))
    return failed("unreadable", "a pull request label did not read");
  return ok({
    merged: pull.merged,
    labels: labels.filter((name) => name !== null),
  });
}

interface Readers {
  launches: typeof readLaunches;
  pull: typeof readPull;
  sessions: typeof readSessions;
  claims: typeof readClaims;
  comments: typeof listCommentsKept;
  comment: typeof commentOnPull;
}

const readers: Readers = {
  launches: readLaunches,
  pull: readPull,
  sessions: readSessions,
  claims: readClaims,
  comments: listCommentsKept,
  comment: commentOnPull,
};

interface Context {
  state: ApplyState;
  observation: RepoObservation;
  kept: KeptStewardRecord;
  proposal: Retry;
  pr: number;
  repo: string;
  read: Readers;
}

function report(context: Context, reason: string): void {
  context.observation.opened.report.unplaced.push({
    target: context.proposal.target,
    record: "forge",
    reason: `Steward retry-followup: ${reason}`,
  });
}

function timeoutSec(context: Context): number {
  return Math.min(10, Math.floor((timeLeftMs(context.state) ?? 10_000) / 1000));
}

function matchingAction(context: Context, digest: StewardDigest) {
  const { proposal, observation } = context;
  return observation.opened.report.actions.find(
    (action) =>
      action.stage === "notify" &&
      action.cause === "followup-failed" &&
      action.target === proposal.target &&
      action.evidence.record === proposal.record &&
      digest.backlog?.some(
        (member) =>
          member.kind === action.cause &&
          member.target === action.target &&
          member.record === proposal.record &&
          member.facts === needFacts(action),
      ),
  );
}

function stillOwed({ state, repo, pr }: Context): Checked<void> {
  const kept = readOutcomes(repo, state.root).get(pr);
  if (kept?.outcome === "done")
    return refuse("the recorded follow-up outcome is done");
  return kept?.unreadable === undefined
    ? ok(undefined)
    : failed("unreadable", "the stored follow-up outcome did not read");
}

/** Read the latest launch again, including reservations the plan might have missed. */
async function failedMarker(context: Context): Promise<Checked<number>> {
  const { state, repo, pr, proposal, read } = context;
  const open = stillOwed(context);
  if (!open.ok) return open;
  const { records, unreadable } = await read.launches(state.root);
  if (unreadable.length > 0)
    return failed("unreadable", "the launch records did not all read");
  const launches = records.filter(
    ({ record }) =>
      record.action === "followup" && record.repo === repo && record.pr === pr,
  );
  if (launches.some(({ state }) => holds(state)))
    return refuse("a follow-up launch still holds the pull request");
  const latest = launches.sort(
    (a, b) =>
      b.record.createdAt.localeCompare(a.record.createdAt) ||
      b.record.id.localeCompare(a.record.id),
  )[0];
  if (
    latest?.record.id !== proposal.record ||
    latest.record.marker === null ||
    latest.result !== "failed" ||
    !transientToolFailure(latest)
  )
    return refuse(
      "the latest follow-up is not the named failed pass with transient tool evidence",
    );
  return ok(latest.record.marker);
}

async function freeToRetry(context: Context): Promise<Checked<void>> {
  const { state, observation, repo, pr, read } = context;
  const seconds = timeoutSec(context);
  if (seconds < 1)
    return failed(
      "unreadable",
      "the tick has no time to read the pull request",
    );
  const pull = await read.pull(repo, pr, seconds);
  if (!pull.ok) return pull;
  if (!pull.value.merged) return refuse("the pull request is not merged");
  const labels = new Set(pull.value.labels.map((label) => label.toLowerCase()));
  const prefixes = [
    observation.opened.section.labels ?? DEFAULT_LABELS,
    DEFAULT_LABELS,
  ];
  if (
    prefixes.some((config) =>
      labels.has(labelName(config, "hold").toLowerCase()),
    )
  )
    return refuse("the pull request is held");
  if (
    prefixes.some((config) =>
      labels.has(labelName(config, "followed-up").toLowerCase()),
    )
  )
    return refuse("the pull request is already followed up");
  const { held } = await holdingAgain(
    () =>
      read.sessions(
        state.runtime,
        observation.opened.repo,
        observation.join,
        undefined,
        boundAt(currentMs() + Math.min(10_000, timeLeftMs(state) ?? 10_000)),
      ),
    (workspace) => workspace.prs.includes(pr),
  );
  return held.kind === "free"
    ? ok(undefined)
    : held.kind === "unknown"
      ? failed("unreadable", held.reason)
      : refuse("a session holds the pull request");
}

function failedClaim(claim: ClaimSays, host: string, record: string): boolean {
  return (
    claim.run === "tick" &&
    claim.host === host &&
    claim.record === record &&
    claim.end?.state === "ended" &&
    claim.end.outcome === "failed"
  );
}

async function readClaims(
  repo: string,
  pr: number,
  login: string | null,
  timeoutSec: number,
  medium: SharedMedium = "forge",
) {
  const comments = await listCommentsKept(
    { repo, number: pr },
    { timeoutSec },
    COMMENT_PAGES,
  );
  if (!comments.ok) return comments;
  const verified = await verifyGitHubListing(repo, comments.value, login, {
    timeoutSec,
  });
  if (
    verified.some(
      (comment) =>
        isRecord(comment) &&
        comment.authorRepositoryWriter === null &&
        readClaim(FOLLOWUP_CLAIM, String(comment.body ?? ""), {
          repo,
          number: pr,
        }) !== null,
    )
  )
    return failed(
      "unreadable",
      "a relevant follow-up marker author's repository permission could not be verified",
    );
  const opened = openSharedRecords(medium, {
    login,
    timeoutSec,
    readComments: async () => ok(verified),
  });
  if (!opened.ok) return failed("unreadable", opened.failure.reason);
  return opened.value.list({ repo, pr }, "followup");
}

function soleTrusted<T extends { id: number; trusted: boolean }>(
  claims: readonly T[],
  marker: number,
): T | null {
  const [claim, ...others] = claims.filter((c) => c.trusted);
  return claim?.id === marker && others.length === 0 ? claim : null;
}

/** The failed marker must be the sole trusted claim, bound to this host and the exact pass. */
async function stillFailed(
  context: Context,
  marker: number,
  expectedReleased: boolean,
): Promise<Checked<"claimed" | "gone">> {
  const { observation, repo, pr, proposal, read } = context;
  const { ctx } = observation;
  const seconds = timeoutSec(context);
  if (seconds < 1)
    return failed(
      "unreadable",
      "the tick has no time to read the failed marker",
    );
  const claims = await read.claims(
    repo,
    pr,
    ctx.login,
    seconds,
    context.state.machine.sharedRecords,
  );
  if (!claims.ok) return claims;
  if (expectedReleased && !claims.value.some((claim) => claim.id === marker))
    return ok("gone");
  const claim = soleTrusted(claims.value, marker);
  if (claim === null)
    return refuse("the failed marker is no longer the sole trusted claim");
  if (!claim.says.ok) return claim.says;
  return failedClaim(claim.says.value, ctx.host, proposal.record)
    ? ok("claimed")
    : refuse("the marker does not record this host's failed pass");
}

/** The weekly and per-PR allowances share the same atomic reservation. */
function reserve({
  state,
  kept,
  proposal,
  repo,
}: Context): "reserved" | "spent" | "cap" | "claimed" {
  const db = stateDb(state.root);
  const now = currentMs();
  return db
    .transaction(() => {
      const active = `
      SELECT 1 FROM steward_records
      WHERE repo = ? AND json_extract(value, '$.kind') = 'retry-followup'
        AND (effect IN (?, ?) OR effect LIKE ?)`;
      const effects = [repo, AUDIT, RELEASED, `${RELEASING}%`] as const;
      if (
        db
          .query(`${active} AND json_extract(value, '$.target') = ? LIMIT 1`)
          .get(...effects, proposal.target) !== null
      )
        return takeStewardRecord(kept.id, "refused", state.root)
          ? "spent"
          : "claimed";
      const recent = db
        .query(
          `${active} AND (effect != ? OR (effect_at_ms > ? AND effect_at_ms <= ?)) LIMIT ?`,
        )
        .all(...effects, RELEASED, now - WEEK_MS, now, WEEKLY_CAP);
      if (recent.length >= WEEKLY_CAP)
        return takeStewardRecord(kept.id, CAP, state.root) ? "cap" : "claimed";
      return takeStewardRecord(kept.id, AUDIT, state.root)
        ? "reserved"
        : "claimed";
    })
    .immediate();
}

function announcement(proposal: Retry): string {
  return (
    "Jig authorized a steward retry-followup once after a transient tool failure. " +
    "The dispatcher checked that this pull request is merged and unheld, no follow-up session holds it, and its sole trusted claim records the failed pass. " +
    "To reverse this authorization, apply the repository's hold label and stop the retry if it has started. " +
    `Failed launch: ${proposal.record}.`
  );
}

/** On replay, resolve an uncertain comment write before sending another one. */
async function auditExists(
  context: Context,
  body: string,
): Promise<Checked<boolean>> {
  const { observation, repo, pr, read } = context;
  const seconds = timeoutSec(context);
  if (seconds < 1)
    return failed("unreadable", "the tick has no time to read the retry audit");
  const self = observation.ctx.login;
  if (self === null)
    return failed("unreadable", "the dispatcher's forge login did not read");
  const listed = await read.comments(
    { repo, number: pr },
    { timeoutSec: seconds },
    COMMENT_PAGES,
  );
  if (!listed.ok) return listed;
  return ok(
    listed.value.some(
      (entry) =>
        isRecord(entry) &&
        entry.body === body &&
        isRecord(entry.user) &&
        typeof entry.user.login === "string" &&
        entry.user.login.toLowerCase() === self.toLowerCase(),
    ),
  );
}

async function audit(context: Context): Promise<Checked<void>> {
  const { repo, pr, proposal, read, kept } = context;
  const body = announcement(proposal);
  if (kept.effect === AUDIT) {
    const exists = await auditExists(context, body);
    if (!exists.ok) return exists;
    if (exists.value) return ok(undefined);
  }
  const permit = context.observation.opened.ownerPermit;
  if (permit !== undefined && !(await permit("steward")))
    return failed("unreadable", OWNER_WAIT);
  const seconds = Math.min(
    timeoutSec(context),
    permit === undefined ? Infinity : OWNER_EFFECT_MS / 1_000,
  );
  return seconds >= 1
    ? read.comment(repo, pr, body, seconds)
    : failed("unreadable", "the tick has no time to post the retry audit");
}

/** Close a reservation whose delete is known not to have happened, which frees its allowance. */
function abandon(context: Context, held: string): void {
  replaceStewardEffect(context.kept.id, held, "refused", context.state.root);
}

/** Report a failed guard; a refusal, unlike an unread answer, ends a pending reservation. */
function settle(
  context: Context,
  failure: { code: string; reason: string },
  held: string | null,
): null {
  report(context, failure.reason);
  if (failure.code === "refused" && held !== null) abandon(context, held);
  return null;
}

/** Record the delete intent immediately before the delete, so only an attempted one reads as uncertain. */
async function release(context: Context, marker: number): Promise<boolean> {
  const { observation, state, kept, repo, pr } = context;
  const permit = observation.opened.ownerPermit;
  if (permit !== undefined && !(await permit("steward"))) {
    report(context, OWNER_WAIT);
    return false;
  }
  const seconds = Math.min(
    timeoutSec(context),
    permit === undefined ? Infinity : OWNER_EFFECT_MS / 1_000,
  );
  if (seconds < 1) {
    report(context, "the pending marker release waits for the next tick");
    return false;
  }
  if (
    releasing(kept.effect) === null &&
    !replaceStewardEffect(kept.id, AUDIT, releaseEffect(marker), state.root)
  )
    return false;
  const released = await observation.ctx.records.release({ repo, pr }, marker, {
    timeoutSec: seconds,
  });
  if (!released.ok && released.failure.code !== "not-found") {
    report(context, released.failure.reason);
    return false;
  }
  return replaceStewardEffect(
    kept.id,
    releaseEffect(marker),
    RELEASED,
    state.root,
  );
}

function canReserve(context: Context): boolean {
  if (context.kept.applied) return true;
  switch (reserve(context)) {
    case "reserved":
      return true;
    case "spent":
      report(context, "the pull request's extra retry is already spent");
      break;
    case "cap":
      report(context, "the repository's weekly retry allowance is spent");
      break;
  }
  return false;
}

/** Leave the audit before releasing the marker, then refresh facts the write may have aged. */
async function auditAndRefresh(
  context: Context,
  marker: number,
): Promise<boolean> {
  const announced = await audit(context);
  if (!announced.ok) {
    report(context, announced.failure.reason);
    return false;
  }
  const stillFree = await freeToRetry(context);
  if (!stillFree.ok) {
    settle(context, stillFree.failure, AUDIT);
    return false;
  }
  return (await sourceMarker(context, AUDIT)) === marker;
}

/** `held` is the pending effect a refusal ends, `null` while nothing is reserved. */
async function sourceMarker(
  context: Context,
  held: string | null,
): Promise<number | null> {
  const marker = await failedMarker(context);
  return marker.ok ? marker.value : settle(context, marker.failure, held);
}

/** Read the marker first on replay so a completed deletion can be recognized after a newer pass starts. */
async function currentFailedMarker(
  context: Context,
  pending: number | null,
): Promise<number | null> {
  const { kept, state } = context;
  const held = kept.applied && kept.effect !== NEED ? kept.effect : null;
  const marker = pending ?? (await sourceMarker(context, held));
  if (marker === null) return null;
  const claim = await stillFailed(context, marker, pending !== null);
  if (!claim.ok) return settle(context, claim.failure, held);
  if (claim.value === "gone") {
    replaceStewardEffect(kept.id, releaseEffect(marker), RELEASED, state.root);
    return null;
  }
  return pending === null || (await sourceMarker(context, held)) === pending
    ? marker
    : null;
}

async function completeRetry(
  context: Context,
  marker: number,
  pending: number | null,
): Promise<boolean> {
  if (!canReserve(context)) return false;
  if (pending === null && !(await auditAndRefresh(context, marker)))
    return false;
  const claim = await stillFailed(context, marker, false);
  if (!claim.ok) {
    settle(
      context,
      claim.failure,
      pending === null ? AUDIT : context.kept.effect,
    );
    return false;
  }
  return release(context, marker);
}

/** Take the reads a check of this record may send from the tick's allowance. */
function takeReads(context: Context, pending: number | null): boolean {
  const listings = context.kept.effect === AUDIT ? 3 : 2;
  const reads =
    pending !== null ? 1 + 2 * COMMENT_PAGES : 2 + listings * COMMENT_PAGES;
  if (takeStewardForgeReads(context.observation, reads)) return true;
  report(context, "the tick has no forge-read allowance for the proposal");
  return false;
}

/** Leave the authorization to a person; an audited reservation ends there. */
function leaveToPerson(context: Context, action: Action): void {
  const { kept, state } = context;
  if (kept.effect === AUDIT)
    replaceStewardEffect(kept.id, AUDIT, NEED, state.root);
  else takeStewardRecord(kept.id, NEED, state.root);
  action.evidence.retryFollowupNeed = true;
}

async function applyToNeed(
  context: Context,
  action: Action,
  allowed: boolean,
  marker: number,
  pending: number | null,
): Promise<void> {
  const { kept, observation } = context;
  const free = await freeToRetry(context);
  if (!free.ok) {
    settle(context, free.failure, kept.applied ? kept.effect : null);
    return;
  }
  if (!allowed) return leaveToPerson(context, action);
  if (await completeRetry(context, marker, pending)) {
    const actions = observation.opened.report.actions;
    actions.splice(actions.indexOf(action), 1);
  }
}

async function checkAndApply(
  context: Context,
  digest: StewardDigest,
  allowed: boolean,
): Promise<void> {
  const action = matchingAction(context, digest);
  const pending = releasing(context.kept.effect);
  const audited = context.kept.effect === AUDIT;
  if (action === undefined && pending === null && !audited) return;
  if (!takeReads(context, pending)) return;
  const marker = await currentFailedMarker(context, pending);
  if (marker === null) return;
  if (action !== undefined)
    return applyToNeed(context, action, allowed, marker, pending);
  // An audited proposal whose need is gone deleted nothing.
  if (audited) abandon(context, AUDIT);
}

/** Authorize a later ordinary follow-up only after the tick verifies the failed claim. */
export async function applyStewardRetryFollowup(
  state: ApplyState,
  observation: RepoObservation,
  kept: KeptStewardRecord,
  digest: StewardDigest,
  read: Readers = readers,
): Promise<void> {
  const proposal = kept.value;
  if (
    proposal.kind !== "retry-followup" ||
    !observation.opened.owner ||
    !observation.opened.stages.has("followup") ||
    observation.opened.section.followupCommand === null
  )
    return;
  const pr = Number(proposal.target.slice("PR #".length));
  if (!Number.isSafeInteger(pr) || pr < 1) return;
  if (kept.applied && !replayRetryFollowup(kept)) return;
  const allowed = stewardRemitAllows(
    "retry-followup",
    state.machine.steward,
    observation.opened.values,
  );
  if (kept.effect === NEED && allowed) return;
  await checkAndApply(
    {
      state,
      observation,
      kept,
      proposal,
      pr,
      repo: observation.opened.repo.slug,
      read,
    },
    digest,
    allowed,
  );
}
