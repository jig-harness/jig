// Scope: what a person can do to the selected record: dispatch an issue with
// their own tracker account, or ask the Hub for a change.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { mayStartAgain } from "./direct-dispatch.ts";
import { h } from "./dom.ts";
import { HubActions, mayOperate } from "./hub-actions.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import {
  dispatchFault,
  hubDispatchIssue,
  type Outcome,
  type PersonalWrites,
} from "./personal-write.ts";
import { SendPanel } from "./send-panel.ts";

/** Whether dispatch (or its held/stopped recovery guidance) belongs on this row. */
function isDispatchable(row: ViewerRowUpdate, hosted: boolean): boolean {
  if (row.issueKey === undefined || row.prNumber !== undefined) return false;
  if (!hosted)
    return row.workflowState === "queued" || row.workflowState === "backlogged";
  return (
    (row.state === "waiting" || row.state === "stopped") &&
    (row.driveState === undefined ||
      row.driveState === "held" ||
      row.driveState === "stopped") &&
    !row.linkedPulls?.some(({ state: pull }) => pull === "open") &&
    mayStartAgain(row) &&
    !row.blockerKinds?.includes("human-decision")
  );
}

function dispatchRights(
  state: LiveState,
  repoId: string,
  hosted: boolean,
  saved: Outcome["attempt"] | undefined,
) {
  const canOperate = (repo: string) =>
    state.authority?.principalKind === "human" && mayOperate(state, repo);
  const allowed = !hosted || canOperate(repoId);
  const recoveryAllowed =
    allowed &&
    (saved?.kind !== "dispatch" ||
      !saved.hosted ||
      canOperate(saved.place.repo));
  return { allowed, recoveryAllowed };
}

export class WorkActions {
  readonly root = h("div", "work-actions");
  readonly #writes: PersonalWrites;
  readonly #dispatch: SendPanel;
  readonly #hub: HubActions;

  constructor(viewer: LiveViewer, writes: PersonalWrites) {
    this.#writes = writes;
    this.#dispatch = new SendPanel(writes);
    this.#hub = new HubActions(viewer);
    this.root.append(this.#dispatch.root, this.#hub.root);
  }

  /** The row comes from the live feed or the current scoped item read. */
  update(state: LiveState, row: ViewerRowUpdate | undefined): void {
    this.root.hidden = !row;
    this.#hub.update(state, row);
    this.#writes.lapse();
    if (!row) {
      this.#dispatch.update(undefined);
      return;
    }
    const subject = this.#writes.dispatchSubject(row);
    const outcome = this.#writes.outcome(subject);
    const hosted = hubDispatchIssue(row);
    const { allowed, recoveryAllowed } = dispatchRights(
      state,
      row.repoId,
      hosted,
      outcome?.attempt,
    );
    const offered =
      state.view?.listed === undefined &&
      ((allowed && isDispatchable(row, hosted)) || outcome !== undefined);
    this.#dispatch.update(
      offered
        ? {
            subject,
            key: JSON.stringify([
              row.evidenceRevision,
              state.scopeEpoch,
              state.authority?.githubPickupLabel,
              state.view?.health.quarantineActive,
            ]),
            repo: hosted ? row.repoId : (row.issueRef?.namespace ?? row.repoId),
            fault: allowed
              ? dispatchFault(row, state)
              : "Your Jig access does not allow dispatch.",
            recoveryAllowed,
            action: "Dispatch",
            hideWhenBlocked: true,
            needsToken: !hosted,
            prepare: (signal) => this.#writes.prepareDispatch(row, signal),
            pending: hosted
              ? "Jig offered this issue to its machine."
              : "The tracker has the assignment. No machine has reported starting it.",
          }
        : undefined,
    );
  }

  dispose(): void {
    this.#dispatch.cancel();
    this.#hub.dispose();
  }
}
