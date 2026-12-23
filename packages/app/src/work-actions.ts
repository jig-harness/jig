// Scope: what a person can do to the selected record: dispatch an issue with
// their own tracker account, or ask the Hub for a change.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h } from "./dom.ts";
import { HubActions } from "./hub-actions.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import {
  dispatchFault,
  hubDispatchIssue,
  type PersonalWrites,
} from "./personal-write.ts";
import { SendPanel } from "./send-panel.ts";

/** Whether dispatch belongs on this row at all: an issue nobody has started. */
function isDispatchable(row: ViewerRowUpdate, state: LiveState): boolean {
  if (row.issueKey === undefined || row.prNumber !== undefined) return false;
  if (!hubDispatchIssue(row))
    return row.workflowState === "queued" || row.workflowState === "backlogged";
  const { authority } = state;
  return (
    authority?.principalKind === "human" &&
    authority.capabilities.includes("work.operate") &&
    row.state === "waiting" &&
    row.driveState === undefined &&
    !row.linkedPulls?.some(({ state: pull }) => pull === "open") &&
    (!row.hostId || !row.linkedPulls?.length) &&
    !row.blockerKinds?.includes("human-decision")
  );
}

export class WorkActions {
  readonly root = h("div", "work-actions");
  readonly #writes: PersonalWrites;
  readonly #viewer: LiveViewer;
  readonly #dispatch: SendPanel;
  readonly #hub: HubActions;

  constructor(viewer: LiveViewer, writes: PersonalWrites) {
    this.#writes = writes;
    this.#viewer = viewer;
    this.#dispatch = new SendPanel(writes);
    this.#hub = new HubActions(viewer);
    this.root.append(this.#dispatch.root, this.#hub.root);
  }

  /** The row comes from the live feed or the current scoped item read. */
  update(state: LiveState, row: ViewerRowUpdate | undefined): void {
    this.root.hidden = !row;
    this.#hub.update(state, row);
    this.#writes.lapse();
    const subject = row && this.#writes.dispatchSubject(row);
    const hosted = row !== undefined && hubDispatchIssue(row);
    const offered =
      row !== undefined &&
      subject !== undefined &&
      state.view?.listed === undefined &&
      (state.phase === "live" ||
        (hosted &&
          state.parallelWork &&
          this.#viewer.openWork.confirmed(row.workId))) &&
      (isDispatchable(row, state) ||
        this.#writes.outcome(subject) !== undefined);
    this.#dispatch.update(
      offered
        ? {
            subject,
            ...(hosted ? { workId: row.workId } : {}),
            key: JSON.stringify([
              row.evidenceRevision,
              state.scopeEpoch,
              state.authority?.githubPickupLabel,
              state.view?.health.quarantineActive,
            ]),
            repo: hosted ? row.repoId : (row.issueRef?.namespace ?? row.repoId),
            fault: dispatchFault(row, state),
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
