// Scope: settling an Inbox item on its own card, with the controls Work and
// Merge use: Publish, Retry and Merge, and with the answer to a write whose
// outcome nobody saw. Each is bound to what the item showed.
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import {
  HubActions,
  mayOperate,
  type RecordedTarget,
  type Settles,
} from "./hub-actions.ts";
import { kindOf } from "./inbox-words.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { MergeActions, type Withheld } from "./merge-actions.ts";
import { PublicationReview } from "./publication-review.ts";
import {
  oneMoreRoundOf,
  type RoundRequestState,
  type RoundWorkRowState,
} from "./round-card.ts";
import { relayHref } from "./routes.ts";
import { UnknownWrite } from "./unknown-write.ts";

export type Press =
  | "Publish"
  | "Retry"
  | "Release"
  | "Merge"
  | "Round"
  | "Answer";

type RowRead = {
  readonly key: string;
  readonly scopeEpoch: number;
  readonly workId: string;
  item: ViewerInboxItem;
  status: "loading" | "loaded" | "missing";
  readonly controller: AbortController;
  row?: ViewerRowUpdate | undefined;
};

/** The press that settles this item here, where the Hub has one for it. */
export function pressOf(item: ViewerInboxItem | undefined): Press | undefined {
  switch (item && kindOf(item)) {
    case "publication":
      return item?.inboxId.startsWith("publication:") ? "Publish" : undefined;
    case "followup":
    case "exhausted":
      return item && /^(exhausted|followup):/.test(item.inboxId)
        ? "Retry"
        : undefined;
    case "refused":
      return "Release";
    case "round":
      return "Round";
    case "merge-ready":
      return "Merge";
    case "unknown-write":
      return "Answer";
    default:
      return undefined;
  }
}

export function mayPress(
  state: LiveState,
  press: Press,
  repoId: string,
): boolean {
  const { authority } = state;
  if (!authority) return false;
  const { capabilities, principalKind } = authority;
  if (press === "Merge") return capabilities.includes("work.merge");
  return (
    mayOperate(state, repoId) &&
    (press === "Retry" || principalKind === "human")
  );
}

/** The request that settles the item, bound to what the item stands for. */
function settles(item: ViewerInboxItem, workRow: RoundWorkRowState): Settles {
  const { inboxId, occurrenceId } = item;
  const press = pressOf(item);
  if (press === "Round") {
    const oneMore = oneMoreRoundOf(item);
    return {
      verb: "round",
      inboxId,
      item,
      occurrence: occurrenceId ?? inboxId,
      workRow,
      ...(oneMore === undefined ? {} : { oneMore }),
    };
  }
  return press === "Release"
    ? {
        verb: "release",
        inboxId,
        ...(occurrenceId === undefined ? {} : { holdId: occurrenceId }),
      }
    : { verb: "retry", inboxId };
}

export class InboxSettlement {
  readonly #viewer: LiveViewer;
  readonly #answered: () => void;
  readonly #publication: PublicationReview;
  readonly #actions: HubActions;
  readonly #merge: MergeActions;
  readonly #write: UnknownWrite;
  #rowRead: RowRead | undefined;

  /** `recorded` hears of each press the Hub has recorded, and what its button
   * said where the card has several; `answered` of each change of what the Hub
   * says about merging or settled controls. */
  constructor(
    viewer: LiveViewer,
    recorded: (
      workId: string,
      press: Press,
      said?: string,
      target?: RecordedTarget,
    ) => void,
    answered: () => void,
  ) {
    this.#viewer = viewer;
    this.#answered = answered;
    this.#publication = new PublicationReview(viewer, (workId) =>
      recorded(workId, "Publish"),
    );
    this.#actions = new HubActions(
      viewer,
      (workId, verb, round, target) =>
        round
          ? recorded(workId, "Round", round, target)
          : recorded(workId, verb === "release" ? "Release" : "Retry"),
      answered,
    );
    this.#merge = new MergeActions(
      viewer,
      (workId) => recorded(workId, "Merge"),
      answered,
    );
    this.#write = new UnknownWrite(viewer, (workId, said) =>
      recorded(workId, "Answer", said),
    );
  }

  controls(press: Press): HTMLElement[] {
    switch (press) {
      case "Publish":
        return [this.#publication.root];
      case "Retry":
      case "Release":
      case "Round":
        return [this.#actions.root];
      case "Merge":
        return [this.#merge.root, this.#merge.dialog];
      case "Answer":
        return [this.#write.root];
    }
  }

  /** Sync scope resets and prune settled intents before rendering the list. */
  sync(state: LiveState): void {
    this.#actions.sync(state);
    if (this.#rowRead && this.#rowRead.scopeEpoch !== state.scopeEpoch) {
      this.#rowRead.controller.abort();
      this.#rowRead = undefined;
    }
  }

  /** Why no control comes for `press`, once the Hub has answered. */
  withheld(press: Press | undefined): Withheld | undefined {
    return press === "Merge" ? this.#merge.withheld : undefined;
  }

  /** Tracked request for a stopped-repair item at its current occurrence. */
  roundRequest(
    item: ViewerInboxItem,
  ):
    | { readonly occurrence: string; readonly state: RoundRequestState }
    | undefined {
    if (pressOf(item) !== "Round") return undefined;
    return this.#actions.roundRequestFor(
      item.inboxId,
      item.occurrenceId ?? item.inboxId,
    );
  }

  /** Whether the Hub can answer `request.show` for `Check outcome`. */
  canCheckOutcome(state: LiveState): boolean {
    return this.#actions.canCheckOutcome(state);
  }

  /** Availability of the Work row that a card's buttons act on. */
  rowState(state: LiveState, item: ViewerInboxItem): RoundWorkRowState {
    if (state.view?.rows.has(item.workId)) return "there";
    if (
      this.#rowRead?.workId === item.workId &&
      this.#rowRead.scopeEpoch === state.scopeEpoch
    ) {
      if (this.#rowRead.status === "loaded" && this.#rowRead.row)
        return "there";
      return this.#rowRead.status === "missing" ? "missing" : "not-loaded";
    }
    return "not-loaded";
  }

  /** A press on the open card waits for the Hub's reply. */
  get busy(): boolean {
    return (
      this.#publication.busy ||
      this.#actions.busy ||
      this.#merge.busy ||
      this.#write.busy
    );
  }

  /** `item` is the open one while it waits and the Hub has confirmed it. */
  update(state: LiveState, item: ViewerInboxItem | undefined): void {
    const press = pressOf(item);
    const on = (wanted: Press) => (press === wanted ? item : undefined);
    const publication = on("Publish");
    const publish = publication?.workId;
    this.#publication.update(
      state,
      { section: "inbox", ...(publish ? { workId: publish } : {}) },
      publish,
      publication?.occurrenceId ?? publication?.inboxId,
    );
    this.#write.update(state, on("Answer"));
    const asked = on("Retry") ?? on("Release") ?? on("Round");
    const askedRow = this.#rowOf(state, asked);
    this.#actions.update(
      state,
      askedRow,
      asked && settles(asked, this.rowState(state, asked)),
    );
    const merge = on("Merge");
    const row = merge && state.view?.rows.get(merge.workId);
    this.#merge.update(
      state,
      merge && row?.prNumber !== undefined
        ? {
            workId: row.workId,
            prNumber: row.prNumber,
            repoId: row.repoId,
            url: row.url ?? null,
            at: relayHref("inbox", merge.inboxId),
            occurrenceId: merge.occurrenceId ?? merge.inboxId,
          }
        : undefined,
    );
  }

  dispose(): void {
    this.#publication.dispose();
    this.#actions.dispose();
    this.#merge.dispose();
    this.#write.dispose();
    this.#rowRead?.controller.abort();
  }

  /** A closed follow-up or stopped PR can have an Inbox card without an open Work row. */
  #rowOf(
    state: LiveState,
    item: ViewerInboxItem | undefined,
  ): ViewerRowUpdate | undefined {
    const { view, phase, scopeEpoch } = state;
    const row = item && view?.rows.get(item.workId);
    const press = item && pressOf(item);
    const key =
      item &&
      !row &&
      phase === "live" &&
      press &&
      mayPress(state, press, item.repoId)
        ? JSON.stringify([scopeEpoch, item.inboxId, item.createdAtMs])
        : undefined;
    if (this.#rowRead?.key === key) {
      if (item && this.#rowRead) this.#rowRead.item = item;
      return row ?? this.#rowRead?.row;
    }
    this.#rowRead?.controller.abort();
    this.#rowRead = undefined;
    if (key && item) this.#loadRow(key, scopeEpoch, item);
    return row;
  }

  #loadRow(key: string, scopeEpoch: number, item: ViewerInboxItem): void {
    const controller = new AbortController();
    const read: RowRead = {
      key,
      scopeEpoch,
      workId: item.workId,
      item,
      status: typeof this.#viewer.show === "function" ? "loading" : "missing",
      controller,
    };
    this.#rowRead = read;
    if (read.status === "missing") return;
    const { signal } = controller;
    const finish = (current: ViewerRowUpdate | undefined) => {
      if (signal.aborted) return;
      read.row = current;
      read.status = current ? "loaded" : "missing";
      const latest =
        this.#viewer.state.view?.inbox.get(read.item.inboxId) ?? read.item;
      this.#actions.update(
        this.#viewer.state,
        current,
        settles(latest, current ? "there" : "missing"),
      );
      this.#answered();
    };
    void this.#viewer
      .show(item.workId, signal)
      .then(({ row: current }) => finish(current))
      .catch(() => finish(undefined));
  }
}
