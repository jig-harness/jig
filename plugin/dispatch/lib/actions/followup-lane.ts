/**
 * The follow-ups' own lane: a follow-up opens its workspace from a per-tick
 * budget of its own (`followup_opens_per_tick`), beside the drive launches'
 * `opens_per_tick` and the notices workspace's reserved open, and no more of
 * them run on the host at once than `followup_concurrency`, counted from
 * the live launch records. A follow-up never spends the launches'
 * allowance, so a drive's launch never waits behind follow-ups; account
 * slots stay shared, so a follow-up still needs an admitted account with a
 * free slot.
 *
 * A follow-up the lane holds back waits for a later tick, and its outcome
 * names what it waits on (`waitsOn`): the lane's budget, the lane's cap,
 * the accounts, the tick's deadline or another admission check. Its detail
 * gives the specific reason.
 */
import { holds } from "../launches.ts";
import type { SessionsReport } from "../runtime/port.ts";
import type { DetachedCheckout, LaunchOutcome } from "../types.ts";
import { holding } from "../holding.ts";
import { joinedTo, stuckWhy } from "../stuck-launches.ts";
import { failureText } from "../../../shared/failure-text.ts";
import type { ApplyState } from "./launch.ts";
import { currentMs } from "../../../shared/time.ts";

/**
 * Why the host runs as many follow-ups as `followup_concurrency` allows;
 * `null` while it runs fewer. A record stuck pending, which the tick
 * notifies to a person and no tick launches again (`stuck-launches.ts`),
 * holds its account's slot but not a place in the lane while the runtime
 * shows no session running on its target, so one launch that never started
 * cannot hold the lane until a person clears it. A stuck record whose
 * target has a session running, or whose sessions cannot be told, keeps its
 * place: that wrapper may run its stage without having claimed the record.
 * A follow-up another tick reserved a slot for, its workspace still opening
 * and its record not yet written, has its place too (`act-yield.ts`).
 * `sessions` is the fresh listing of repository `repo`; a record of another
 * repository is judged by the listing its own observation read this tick
 * (`state.sessionsOf`), and keeps its place when there is none.
 */
export function laneCapWait(
  state: ApplyState,
  sessions: SessionsReport,
  repo: string,
): string | null {
  const cap = state.machine.followupConcurrency;
  const nowMs = currentMs();
  const running = state.records.filter((r) => {
    if (r.record.action !== "followup" || !holds(r.state)) return false;
    const seen =
      r.record.repo === repo ? sessions : state.sessionsOf?.get(r.record.repo);
    if (seen === undefined) return true;
    const clock = {
      nowMs,
      unclaimedAfterMs: state.machine.unclaimedAfterMs,
      sessions: seen,
    };
    return !(
      stuckWhy(r, clock) !== null &&
      holding(seen, joinedTo(r.record)).kind === "free"
    );
  }).length;
  const opening = [...(state.foreign?.values() ?? [])].filter(
    (r) => r.kind === "followup",
  ).length;
  return running + opening < cap
    ? null
    : `the host runs ${running + opening} follow-ups, the ${cap} its followup_concurrency allows; a later tick starts this one`;
}

/** Why the tick has opened every workspace `followup_opens_per_tick` covers; `null` while one is left. */
export function laneBudgetWait(state: ApplyState): string | null {
  const budget = state.machine.followupOpensPerTick;
  return (state.followupOpened ?? 0) < budget
    ? null
    : `this tick has opened the ${budget} follow-up workspaces its followup_opens_per_tick covers; a later tick opens this one`;
}

/** A workspace, as a launch record names it. */
export type WorkspaceRef = { id: string; path: string };

/**
 * The runtime's sessions read afresh by `read`, and the workspace joined to
 * pull request `pr` (`undefined` when none is); or why they could not be
 * read. A listing that fails cannot say no workspace is joined, so the
 * follow-up waits rather than spend the lane's budget opening one on a guess.
 */
export async function joinedWorkspace(
  read: () => Promise<SessionsReport>,
  pr: number,
): Promise<
  | { sessions: SessionsReport; joined: WorkspaceRef | undefined }
  | { failed: string }
> {
  let sessions: SessionsReport;
  try {
    sessions = await read();
  } catch (error) {
    return { failed: failureText(error) };
  }
  if (!sessions.ok) return { failed: sessions.reason };
  const joined = sessions.workspaces.find((w) => w.prs.includes(pr));
  return {
    sessions,
    joined:
      joined === undefined ? undefined : { id: joined.id, path: joined.path },
  };
}

/** Where the open left a checkout it detached, the branch it kept, and the rescue branch its unpushed commits are on where it has one. */
function leftText(detached: DetachedCheckout): string {
  const at = `at ${detached.path} detached at ${detached.head.slice(0, 12)}`;
  return detached.rescue === undefined
    ? `left the idle checkout ${at}, its branch ${detached.branch} kept`
    : `left the checkout ${at}, its unpushed commits kept on the rescue branch ${detached.rescue.branch} in ${detached.rescue.clone}, which nothing pushes or collects`;
}

/**
 * An outcome that lists the idle checkout its open detached,
 * launched or waiting: a leftover tree never blocks a follow-up, and nothing
 * of it is deleted, so the follow-up says where it is and which branch it
 * kept for whoever clears it. A later tick finds the branch free and would
 * not see the checkout again.
 */
export function leftBehind(
  outcome: LaunchOutcome,
  detached: DetachedCheckout | undefined,
): LaunchOutcome {
  if (detached === undefined) return outcome;
  return {
    ...outcome,
    detached,
    detail: `${outcome.detail}; ${leftText(detached)}`,
  };
}
