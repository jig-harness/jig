// Scope: what a person can do to the selected record: dispatch an issue with
// their own tracker account, or ask the Hub for a change.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h } from "./dom.ts";
import { HubActions } from "./hub-actions.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import {
  dispatchFault,
  hostedIssue,
  type PersonalWrites,
} from "./personal-write.ts";
import { SendPanel } from "./send-panel.ts";

/** Whether dispatch belongs on this row at all: an issue nobody has started. */
function isDispatchable(row: ViewerRowUpdate): boolean {
  return (
    row.issueKey !== undefined &&
    row.prNumber === undefined &&
    (hostedIssue(row)
      ? row.state === "waiting"
      : row.workflowState === "queued" || row.workflowState === "backlogged")
  );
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

  /** `row` comes from the committed feed, the only evidence an action may use. */
  update(state: LiveState, row: ViewerRowUpdate | undefined): void {
    this.root.hidden = !row;
    this.#hub.update(state, row);
    this.#writes.lapse();
    const subject = row && this.#writes.dispatchSubject(row);
    const offered =
      row !== undefined &&
      subject !== undefined &&
      state.view?.listed === undefined &&
      (isDispatchable(row) || this.#writes.outcome(subject) !== undefined);
    this.#dispatch.update(
      offered
        ? {
            subject,
            key: JSON.stringify([
              row.evidenceRevision,
              state.scopeEpoch,
              state.authority?.githubPickupLabel,
            ]),
            repo: hostedIssue(row)
              ? row.repoId
              : (row.issueRef?.namespace ?? row.repoId),
            fault: dispatchFault(row, state),
            action: "Dispatch",
            prepare: (signal) => this.#writes.prepareDispatch(row, signal),
            pending: hostedIssue(row)
              ? "GitHub has the pickup label. The Hub still needs to evaluate it."
              : "The tracker has the assignment. No host has reported starting it.",
          }
        : undefined,
    );
  }

  dispose(): void {
    this.#dispatch.cancel();
    this.#hub.dispose();
  }
}
