// Scope: settling an Inbox item on its own card, with the controls Work and
// Merge use: Publish, Retry and Merge, and with the answer to a write whose
// outcome nobody saw. Each is bound to what the item showed.
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { HubActions, mayOperate } from "./hub-actions.ts";
import { kindOf } from "./inbox-words.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { MergeActions, type Withheld } from "./merge-actions.ts";
import { PublicationReview } from "./publication-review.ts";
import { oneMoreRoundOf } from "./round-card.ts";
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
  key: string;
  controller: AbortController;
  row?: ViewerRowUpdate;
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
function settles(item: ViewerInboxItem) {
  const { inboxId, occurrenceId } = item;
  const press = pressOf(item);
  if (press === "Round") {
    const oneMore = oneMoreRoundOf(item);
    return {
      verb: "round",
      inboxId,
      occurrence: occurrenceId ?? inboxId,
      ...(oneMore === undefined ? {} : { oneMore }),
    } as const;
  }
  return press === "Release"
    ? ({
        verb: "release",
        inboxId,
        ...(occurrenceId === undefined ? {} : { holdId: occurrenceId }),
      } as const)
    : ({ verb: "retry", inboxId } as const);
}

export class InboxSettlement {
  readonly #viewer: LiveViewer;
  readonly #publication: PublicationReview;
  readonly #actions: HubActions;
  readonly #merge: MergeActions;
  readonly #write: UnknownWrite;
  #rowRead: RowRead | undefined;

  /** `recorded` hears of each press the Hub has recorded, and what its button
   * said where the card has several; `answered` of each change of what the Hub
   * says about merging. */
  constructor(
    viewer: LiveViewer,
    recorded: (workId: string, press: Press, said?: string) => void,
    answered: () => void,
  ) {
    this.#viewer = viewer;
    this.#publication = new PublicationReview(viewer, (workId) =>
      recorded(workId, "Publish"),
    );
    this.#actions = new HubActions(
      viewer,
      (workId, verb, round) =>
        round
          ? recorded(workId, "Round", round)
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

  /** Why no control comes for `press`, once the Hub has answered. */
  withheld(press: Press | undefined): Withheld | undefined {
    return press === "Merge" ? this.#merge.withheld : undefined;
  }

  /** The state of a request sent from a stopped-repair card, if any. */
  roundState(item: ViewerInboxItem): "pending" | "settled" | undefined {
    if (pressOf(item) !== "Round") return undefined;
    return this.#actions.requestStateFor(
      item.inboxId,
      item.occurrenceId ?? item.inboxId,
    );
  }

  /** Whether the row that a card's buttons act on is loaded. */
  hasRow(state: LiveState, item: ViewerInboxItem): boolean {
    return (
      state.view?.rows.has(item.workId) === true ||
      this.#rowRead?.row?.workId === item.workId
    );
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
    this.#actions.update(
      state,
      this.#rowOf(state, asked),
      asked && settles(asked),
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

  /** A closed follow-up can have an Inbox card without an open Work row. */
  #rowOf(
    state: LiveState,
    item: ViewerInboxItem | undefined,
  ): ViewerRowUpdate | undefined {
    const { view, phase, scopeEpoch } = state;
    const row = item && view?.rows.get(item.workId);
    const key =
      item && !row && phase === "live" && mayPress(state, "Retry", item.repoId)
        ? JSON.stringify([scopeEpoch, item.inboxId, item.createdAtMs])
        : undefined;
    if (this.#rowRead?.key === key) return row ?? this.#rowRead?.row;
    this.#rowRead?.controller.abort();
    this.#rowRead = undefined;
    if (key && item) {
      const read: RowRead = { key, controller: new AbortController() };
      this.#rowRead = read;
      const { signal } = read.controller;
      void this.#viewer
        .show(item.workId, signal)
        .then(({ row: current }) => {
          if (signal.aborted) return;
          read.row = current;
          this.#actions.update(this.#viewer.state, current, settles(item));
        })
        .catch(() => undefined);
    }
    return row;
  }
}
