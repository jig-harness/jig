/** Durable steward recovery witnesses at initial reservation and pending replay. */
import { createHash } from "node:crypto";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { listComments } from "../../shared/records/forge-claims.ts";
import { isTrustedAuthor } from "../../shared/trusted-authors.ts";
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

/** Leave the operator a reversible record before the widened launch can start. */
async function announceRedrive(
  state: ApplyState,
  record: LaunchRecord,
  pr: number,
  change: string,
): Promise<Outcome<void, "unreadable" | "refused">> {
  const witness = createHash("sha256")
    .update(change)
    .digest("hex")
    .slice(0, 12);
  const body =
    "Jig authorized a steward redrive after the failed check passed on the base or another run of this head. " +
    "To reverse the authorization, hold this pull request and stop the drive if it has started. " +
    `Authorization reference: ${witness}.`;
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
  if (
    existing.value.some(
      (c) =>
        isRecord(c) &&
        c.body === body &&
        isRecord(c.user) &&
        typeof c.user.login === "string" &&
        typeof c.author_association === "string" &&
        isTrustedAuthor(c.user.login, c.author_association, null),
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
  const announced = await announceRedrive(state, record, record.pr, change);
  if (announced.ok) return null;
  releaseStewardRecord(id, state.root);
  const failure = readFailureOf(announced.failure);
  const classification = failure === undefined ? "" : `[${failure.class}] `;
  return `the redrive comment could not be kept: ${classification}${announced.failure.reason}`;
}

/** Admission waits leave authorization pending; a durable reservation claims it immediately before launch. */
export async function startCheckedRecovery(
  state: ApplyState,
  action: Action,
  record: LaunchRecord,
  slots: Slots,
  claimer?: LaunchClaimer,
): Promise<LaunchOutcome> {
  if (action.steward?.kind === "redrive") {
    const refused = await reserveAndAnnounceRedrive(
      state,
      record,
      action.steward.id,
    );
    if (refused !== null) return waits(action, refused);
  } else if (
    action.steward &&
    !claimStewardRecord(action.steward.id, state.root)
  ) {
    return waits(action, "the steward decision was already claimed");
  }
  const result = await startRecord(state, record, slots, claimer);
  if (action.steward && result.record === null)
    releaseStewardRecord(action.steward.id, state.root);
  return result;
}
