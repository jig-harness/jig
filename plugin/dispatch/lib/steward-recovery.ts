/** Durable steward recovery witnesses at initial reservation and pending replay. */
import { createHash } from "node:crypto";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { listComments } from "../../shared/records/forge-claims.ts";
import {
  repositoryAuthorTrust,
  verifyGitHubComments,
} from "../../shared/trusted-authors.ts";
import type { Slots } from "./accounts.ts";
import {
  startRecord,
  timeLeftMs,
  waits,
  type ApplyState,
  type LaunchClaimer,
} from "./actions/launch.ts";
import type { LaunchRecord } from "./launches.ts";
import { stewardFresh } from "./steward-apply.ts";
import {
  claimStewardRecord,
  releaseStewardRecord,
  stewardRecords,
} from "./steward.ts";
import { readFailureOf } from "./read-failures.ts";
import { reserveStewardRedrive } from "./steward-redrive.ts";
import { currentMs } from "../../shared/time.ts";
import { commentOnPull } from "./forge.ts";
import type { Action, DrivenPr, LaunchOutcome } from "./types.ts";

/** A current human stop or hold wins before the persisted recovery witness is considered. */
export function recoveryReplayReading(
  record: LaunchRecord,
  read: DrivenPr | null,
  held: (pr: DrivenPr) => boolean,
  root?: string,
  redriveAllowed = false,
): Outcome<DrivenPr, "refused"> {
  if (read === null)
    return failed("refused", "its ledger cannot be read again");
  if (held(read))
    return failed("refused", "a person's hold label is on it now");
  if (record.stewardDecision === undefined) return ok(read);
  const decision = stewardRecords(record.repo, root).find(
    (r) =>
      r.id === record.stewardDecision &&
      (r.value.kind === "rearm" || r.value.kind === "redrive"),
  );
  if (
    (decision?.value.kind !== "rearm" && decision?.value.kind !== "redrive") ||
    !decision.applied ||
    (decision.effect !== null && decision.effect !== record.id)
  )
    return failed("refused", "the steward recovery witness cannot be verified");
  if (decision.value.kind === "redrive")
    return redriveAllowed && Number(read.evidence.parked ?? 0) === 0
      ? ok(read)
      : failed(
          "refused",
          "current policy or a registry park holds this extra drive",
        );
  const fresh = stewardFresh(
    read,
    { steward: { id: decision.id, facts: decision.value.facts } },
    false,
  );
  return fresh === null
    ? failed("refused", "the steward recovery no longer reads")
    : ok(fresh);
}

/** The comment that announces a steward redrive of `change`, which a person reverses by holding the pull request. */
export function redriveAnnouncement(change: string): string {
  const witness = createHash("sha256")
    .update(change)
    .digest("hex")
    .slice(0, 12);
  return (
    "Jig authorized a steward redrive after the failed check passed on the base or another run of this head. " +
    "To reverse the authorization, hold this pull request and stop the drive if it has started. " +
    `Authorization reference: ${witness}.`
  );
}

/** Leave the operator a reversible record before the widened launch can start. */
async function announceRedrive(
  state: ApplyState,
  record: LaunchRecord,
  pr: number,
  change: string,
  self: string | null,
): Promise<Outcome<void, "unreadable" | "refused">> {
  const body = redriveAnnouncement(change);
  const timeout = () => {
    const left = timeLeftMs(state);
    return left === null ? 10 : Math.min(10, Math.floor(left / 1000));
  };
  const readTimeout = timeout();
  if (readTimeout < 1)
    return failed(
      "unreadable",
      "the tick has no time to read the redrive comment",
    );
  const existing = await listComments(
    { repo: record.repo, number: pr },
    { timeoutSec: readTimeout },
  );
  if (!existing.ok) return existing;
  const verified = await verifyGitHubComments(
    existing.value,
    repositoryAuthorTrust(record.repo, { timeoutSec: timeout() }),
    (c) => isRecord(c) && c.body === body,
    self,
  );
  if (
    verified.some(
      (c) =>
        isRecord(c) && c.body === body && c.authorRepositoryWriter === true,
    )
  )
    return ok(undefined);
  const writeTimeout = timeout();
  if (writeTimeout < 1)
    return failed(
      "unreadable",
      "the tick has no time to post the redrive comment",
    );
  return commentOnPull(record.repo, pr, body, writeTimeout);
}

async function reserveAndAnnounceRedrive(
  state: ApplyState,
  record: LaunchRecord,
  id: number,
  self: string | null,
): Promise<string | null> {
  const change = record.redrive?.change;
  if (record.pr === null || change === undefined)
    return "the extra CI re-drive has no pull request head";
  const reservation = reserveStewardRedrive(
    id,
    record.repo,
    record.pr,
    change,
    currentMs(),
    state.root,
  );
  switch (reservation) {
    case "head":
      return "the steward already granted an extra drive for this head";
    case "cap":
      return "the steward's weekly flake re-drive cap is spent";
    case "claimed":
      return "the steward decision was already claimed";
  }
  const announced = await announceRedrive(
    state,
    record,
    record.pr,
    change,
    self,
  );
  if (announced.ok) return null;
  releaseStewardRecord(id, state.root);
  const failure = readFailureOf(announced.failure);
  const classification = failure === undefined ? "" : `[${failure.class}] `;
  return `the redrive comment could not be kept: ${classification}${announced.failure.reason}`;
}

/** How a checked recovery starts: the launch claim, the forge login the tick writes as, and a last check of the pull request. */
export interface RecoveryStart {
  claimer?: LaunchClaimer | undefined;
  /** The forge login the tick is signed in as, whose own announcement counts whatever its association; `null` when unknown. */
  self?: string | null;
  /** Why the pull request no longer wants the extra drive (a new head, a hold, a registry park), read after its announcement; `null` when it still does. */
  recheck?: () => Promise<string | null>;
}

/** Admission waits leave authorization pending; a durable reservation claims it immediately before launch. */
export async function startCheckedRecovery(
  state: ApplyState,
  action: Action,
  record: LaunchRecord,
  slots: Slots,
  start: RecoveryStart = {},
): Promise<LaunchOutcome> {
  if (action.steward?.kind === "redrive") {
    const refused = await reserveAndAnnounceRedrive(
      state,
      record,
      action.steward.id,
      start.self ?? null,
    );
    if (refused !== null) return waits(action, refused);
    // The announcement's reads and write take time: a head, hold or park that
    // arrived meanwhile stops the start and gives the reservation back.
    const moved = await rechecked(start.recheck);
    if (moved !== null) {
      releaseStewardRecord(action.steward.id, state.root);
      return waits(action, moved);
    }
  } else if (
    action.steward &&
    !claimStewardRecord(action.steward.id, state.root)
  ) {
    return waits(action, "the steward decision was already claimed");
  }
  const result = await startRecord(
    state,
    record,
    slots,
    recheckedClaimer(action, start),
  );
  if (action.steward && result.record === null)
    releaseStewardRecord(action.steward.id, state.root);
  return result;
}

/** The last check of a redrive, its failure to run read as a reason to stop, so the caller gives its claim back. */
async function rechecked(
  recheck: (() => Promise<string | null>) | undefined,
): Promise<string | null> {
  if (recheck === undefined) return null;
  try {
    return await recheck();
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return `the last check of the pull request failed: ${why}`;
  }
}

/** A redrive's claim waits on the forge, so the last check runs after it and before the runtime call; a move gives the claim back. */
export function recheckedClaimer(
  action: Action,
  start: RecoveryStart,
): LaunchClaimer | undefined {
  const { claimer, recheck } = start;
  if (claimer === undefined || recheck === undefined) return claimer;
  if (action.steward?.kind !== "redrive") return claimer;
  return {
    claim: async (record, replay) => {
      const taken = await claimer.claim(record, replay);
      if ("refused" in taken) return taken;
      const moved = await rechecked(recheck);
      if (moved === null) return taken;
      await claimer.release(record, taken.claim);
      return { refused: moved };
    },
    release: (record, claim) => claimer.release(record, claim),
  };
}
