import { type CommittedView, rowChangesSince } from "./viewer-state.ts";
import type {
  FeedReceiptGetReply,
  FeedThreadGetReply,
  ViewerRowUpdate,
  WorkShowReply,
} from "@jig/protocol/contract";
import {
  button,
  h,
  link,
  notice,
  replaceWithFocus,
  sourceLink,
  timestamp,
} from "./dom.ts";
import { epicOfRow } from "./epic-progress.ts";
import { MergeActions } from "./merge-actions.ts";
import type { MergesAsked } from "./merges-asked.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { onDemandReadDue } from "./viewer-rules.ts";
import {
  currentApproval,
  type MergeStatus,
  mergeStatus,
  unansweredMerge,
} from "./merge-evidence.ts";
import {
  mergeIdentity,
  mergeImpact,
  mergeProof,
  mergeStanding,
  whyNotYours,
} from "./merge-detail.ts";
import { othersReady } from "./merge-order.ts";
import { prose, revealProse } from "./prose.ts";
import { PublicationReview } from "./publication-review.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import { displayHost, hasFleetAccess, visibleHosts } from "./query.ts";
import {
  approvalSummary,
  approvedByForge,
  approvalTimeline,
  linkedRecords,
  progress,
  pullFacts,
  readyReason,
  reasonText,
  recordId,
  recordLinks,
  statusBadges,
} from "./record-presentation.ts";
import { repoName } from "./repo.ts";
import { hostHref, inboxHref, relayHref, type Route } from "./routes.ts";
import { endedAtAddress, endedHref } from "./ended-filter.ts";
import { outsideWorkHref, workGroupAtAddress } from "./work-groups.ts";
import type { WorkActions } from "./work-actions.ts";
import { type TimeFact, tick, timeFacts } from "./work-time.ts";
import { WorkDiffSection } from "./work-diff.ts";
import { WorkRoundsSection } from "./work-rounds-section.ts";

import {
  completeFeed,
  feedAfter,
  markWorkConfirmed,
  type Positioned,
  viewRow,
  workReadReady,
} from "./open-view.ts";

type Detail = Positioned<WorkShowReply["payload"]>;
type Extra = FeedReceiptGetReply["payload"] | FeedThreadGetReply["payload"];

function extraSummary(item: Extra | undefined): string | undefined {
  if (!item) return undefined;
  if ("threadId" in item) {
    return `${item.resolved ? "Resolved" : "Open"} · ${item.threadId}`;
  }
  return `${item.outcome} · ${item.receiptId}`;
}

function extraDetails(extra: { item?: Extra; message?: string }): HTMLElement {
  const { item, message } = extra;
  return h(
    "div",
    "extra-detail",
    h("strong", "", extraSummary(item) ?? message ?? "Loading detail…"),
    item?.summary && prose(item.summary),
    item && "recordedAtMs" in item ? timestamp(item.recordedAtMs) : undefined,
  );
}

function inMergeQueue(status: MergeStatus): boolean {
  return status !== undefined;
}

/** Where the work runs, in the words of the bar above its title. */
export function hostText(
  row: ViewerRowUpdate,
  state: LiveState,
): string | undefined {
  if (!hasFleetAccess(state) || !row.hostId) return undefined;
  const host = visibleHosts(state).find(({ hostId }) => hostId === row.hostId);
  return host?.displayName;
}

function ranOnLine(
  row: ViewerRowUpdate,
  state: LiveState,
  detail?: Detail,
): HTMLElement | undefined {
  const ranOn = detail?.ranOn;
  if (!ranOn) return undefined;
  if (ranOn.name === null)
    return h("p", "detail-ran-on", "Ran on a personal machine");
  const host =
    hasFleetAccess(state) && row.hostId
      ? visibleHosts(state).find(({ hostId }) => hostId === row.hostId)
      : undefined;
  return h(
    "p",
    "detail-ran-on",
    "Ran on ",
    host ? link(ranOn.name, hostHref(host.hostId), "inline-link") : ranOn.name,
  );
}

/** The pages of this record that hold more of it than its details do. */
function elsewhere(
  row: ViewerRowUpdate,
  route: Route,
  status: MergeStatus,
  state: LiveState,
): HTMLElement {
  const links = h("p", "detail-links");
  const add = (text: string, href: string) =>
    links.append(link(text, href, "inline-link"));
  const question = [...(state.view?.inbox.values() ?? [])].find(
    (item) => item.workId === row.workId && item.category === "needs-decision",
  );
  if (question) add("View decision →", relayHref("inbox", question.inboxId));
  if (route.section === "merge")
    add("View in Work →", relayHref("work", row.workId));
  else if (state.view?.listed === undefined && inMergeQueue(status))
    add("View in Merge →", relayHref("merge", row.workId));
  const epic =
    route.section !== "epic" && epicOfRow(row, state.view?.rows.values() ?? []);
  if (epic)
    add(`Epic ${[...new Set([epic.key, epic.name])].join(" ")} →`, epic.href);
  links.hidden = links.childElementCount === 0;
  return links;
}

/** What a follow-up wrote to the tracker, also when it then failed. */
const trackerWrites = (
  writes: NonNullable<ViewerRowUpdate["followupWrites"]>,
) =>
  h(
    "div",
    "followup-writes",
    h("p", "muted reason", "The follow-up wrote to the tracker:"),
    h(
      "ul",
      "",
      ...writes.map(({ what, url }) =>
        h("li", "", `${revealProse(what)} `, sourceLink(url, url)),
      ),
    ),
  );

function recordIntroduction(
  row: ViewerRowUpdate,
  route: Route,
  status: MergeStatus,
  state: LiveState,
): HTMLElement {
  const host = hostText(row, state);
  return h(
    "div",
    "detail-intro",
    h(
      "div",
      "detail-identity",
      h(
        "span",
        "eyebrow",
        repoName(row.repoId, false, state.view?.repoIcons),
        host && ` · ${host}`,
      ),
      h(
        "span",
        "record-identity",
        ...recordLinks(row).map(({ text, url }) => sourceLink(text, url)),
      ),
    ),
    h("h2", "", row.title ?? recordId(row)),
    statusBadges(row, state.now, state.view?.listed !== undefined),
    progress(row),
    row.reason && reasonText(row.reason),
    row.attemptDecline &&
      h("p", "muted reason attempt-decline", revealProse(row.attemptDecline)),
    row.followupWrites && trackerWrites(row.followupWrites),
    h(
      "p",
      "muted",
      "Updated ",
      timestamp(row.updatedAtMs),
      row.hostId === null &&
        row.issueKey !== undefined &&
        ` · ${displayHost(row, new Map())}`,
    ),
    elsewhere(row, route, status, state),
  );
}

function recordFacts(
  row: ViewerRowUpdate,
  state: LiveState,
  committed: boolean,
  detail?: Detail,
): HTMLElement {
  return h(
    "section",
    "detail-section",
    ranOnLine(row, state, detail),
    row.assignee !== undefined &&
      h(
        "p",
        "",
        row.assignee === null ? "Unassigned" : `Assigned to ${row.assignee}`,
      ),
    row.issueLabels?.length
      ? h("p", "labels", "Issue labels · ", row.issueLabels.join(" · "))
      : undefined,
    row.pullLabels?.length
      ? h("p", "labels", "Pull request labels · ", row.pullLabels.join(" · "))
      : undefined,
    pullFacts(row, false),
    approvalSummary(row, state, committed),
    detail?.activeAttempt != null &&
      h("p", "", `Active attempt ${detail.activeAttempt}`),
  );
}

/** What a change adds and removes. The areas it touches, and their risk, join
 * it once the Hub reports them. */
function sizeOf({ additions, deletions }: ViewerRowUpdate) {
  return additions === undefined && deletions === undefined
    ? undefined
    : h(
        "p",
        "detail-lines",
        "Changed lines ",
        h(
          "code",
          "",
          h("span", "good", `+${additions ?? "?"}`),
          " ",
          h("span", "bad", `−${deletions ?? "?"}`),
        ),
      );
}

/** Passing over rows with a held key asks the Hub only where it rests. */
const STEADY_MS = 150;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const RETRY_MS = 3_000;
const RETRY_MAX_MS = 60_000;
/** Then the page rests until the feed changes, the connection returns, or the
 * item is opened again. */
const RETRIES_MAX = 6;
const passing = new Set(["hub-busy", "rate-limited", "recovery-paused"]);

/** How long to wait before a failed read may be asked again, or undefined
 * where the Hub's answer would stay the same or enough was asked. */
export function passingMs(error: unknown, retries: number): number | undefined {
  if (retries >= RETRIES_MAX) return undefined;
  if (error instanceof ViewerError && error.code === "superseded")
    return Math.min(STEADY_MS * 2 ** retries, RETRY_MS);
  const isPassing =
    error instanceof ViewerError
      ? passing.has(error.code)
      : error instanceof TypeError ||
        (error instanceof DOMException && error.name === "TimeoutError");
  if (!isPassing) return undefined;
  return Math.max(
    Math.min(RETRY_MS * 2 ** retries, RETRY_MAX_MS),
    hubWaitMs(error),
  );
}

const hubWaitMs = (error: unknown): number =>
  error instanceof ViewerError ? (error.retryMs ?? 0) : 0;

/** Whether two reads describe one version of an item. */
function sameVersion(row: ViewerRowUpdate, other: ViewerRowUpdate): boolean {
  return (
    row.repoId === other.repoId &&
    row.evidenceRevision === other.evidenceRevision &&
    row.state === other.state &&
    row.attempt === other.attempt &&
    row.updatedAtMs === other.updatedAtMs &&
    row.closedAtMs === other.closedAtMs
  );
}

/** Details are read separately, and must agree with the current feed row. */
function detailsChanged(
  row: ViewerRowUpdate | undefined,
  previous: ViewerRowUpdate | undefined,
  shown: ViewerRowUpdate | undefined,
): boolean {
  if (!row) return false;
  return (
    (shown !== undefined && !sameVersion(row, shown)) ||
    (previous !== undefined && row.reason !== previous.reason)
  );
}

/** What a feed answer says of the open item. A replacement snapshot cannot say
 * why it leaves the item out, so that needs another read too. */
function feedMove(
  id: string,
  before: CommittedView | undefined,
  feed: CommittedView,
) {
  const row = feed.rows.get(id);
  const previous = before?.rows.get(id);
  const change = rowChangesSince(before, feed);
  const withdrew = change?.removed.has(id) === true || (!!previous && !row);
  const unexplained = !change && !row;
  const reread = withdrew || previous !== row || unexplained;
  return { row, previous, withdrew, reread };
}

export class WorkDetail {
  readonly root = h("aside", "work-detail");
  readonly #body = h("div", "detail-body");
  /** What stands below the review rounds: approval history and the rest. */
  readonly #later = h("div", "detail-body detail-later");
  readonly #viewer: LiveViewer;
  readonly #actions: WorkActions;
  readonly #merge: MergeActions;
  readonly #rounds: WorkRoundsSection;
  readonly #diff: WorkDiffSection;
  readonly #publication: PublicationReview;
  #show: Detail | undefined;
  #extra: { key: string; item?: Extra; message?: string } | undefined;
  #showSignal: AbortController | undefined;
  #again: ReturnType<typeof setTimeout> | undefined;
  #retries = 0;
  #notBefore = 0;
  #extraSignal: AbortController | undefined;
  #message: string | undefined;
  /** Which of the closed facts a person has opened, kept as records change. */
  readonly #opened = new Set<string>();
  #state: LiveState;
  #route: Route = { section: "work" };
  #pick = "";
  #id: string | undefined;
  #leftFeed = false;
  #withdrawn = false;
  #confirmed = false;
  /** When the last details were asked for. */
  #asked = Number.NEGATIVE_INFINITY;
  #askedAt = 0;
  #key = "";

  /** `asked` hears of each merge that was asked for here. */
  constructor(viewer: LiveViewer, actions: WorkActions, asked?: MergesAsked) {
    this.#viewer = viewer;
    this.#actions = actions;
    this.#merge = new MergeActions(viewer, undefined, undefined, asked);
    this.#rounds = new WorkRoundsSection(viewer);
    this.#diff = new WorkDiffSection(viewer);
    this.#publication = new PublicationReview(viewer);
    this.#body.tabIndex = -1;
    this.root.append(
      this.#body,
      this.#diff.root,
      this.#publication.root,
      this.#rounds.root,
      this.#later,
      actions.root,
      this.#merge.root,
      this.#merge.dialog,
    );
    this.#state = viewer.state;
    this.root.tabIndex = -1;
    this.root.setAttribute("aria-label", "Work details");
    this.root.hidden = true;
  }

  /** `pick` is what Merge calls the item in its order. */
  update(
    state: LiveState,
    route: Route,
    defaultId?: string,
    pick = "Pull request",
  ): void {
    const id = route.workId ?? defaultId;
    const changed = this.#forget(state, id, route.section === "merge");
    const connected = workReadReady(state) && !workReadReady(this.#state);
    this.#state = state;
    this.#route = route;
    this.root.classList.toggle("merge-pane", route.section === "merge");
    this.#pick = pick;
    this.#id = id;
    this.#updateReads(id, changed, connected || this.#outsideReadDue(id));
    this.#render();
    const committed = id ? state.view?.rows.get(id) : undefined;
    this.#publication.update(
      state,
      route,
      this.#openConfirmed(id) ? id : committed?.workId,
    );
  }

  #outsideReadDue(id: string | undefined): boolean {
    return (
      id !== undefined &&
      !this.#showSignal &&
      !this.#state.view?.rows.has(id) &&
      onDemandReadDue(this.#state, this.#askedAt)
    );
  }

  /** Drops what a change makes stale, and says whether anything changed. */
  #forget(state: LiveState, id: string | undefined, follow: boolean): boolean {
    const moved =
      id !== this.#id || state.scopeEpoch !== this.#state.scopeEpoch;
    const legacyChanged =
      !state.parallelWork && state.dataVersion !== this.#state.dataVersion;
    if (moved || legacyChanged) this.#cancelReads();
    if (moved) {
      this.#withdrawn = false;
      this.#leftFeed = false;
      this.#dropDetails();
    }
    const changed =
      moved || this.#reconcileFeed(state, id, follow) || legacyChanged;
    if (changed) {
      this.#extra = undefined;
      this.#message = undefined;
    }
    return changed;
  }

  #dropDetails(): void {
    this.#show = undefined;
    this.#confirmed = false;
  }

  #reconcileFeed(
    state: LiveState,
    id: string | undefined,
    follow: boolean,
  ): boolean {
    const feed = completeFeed(state);
    const before = completeFeed(this.#state);
    if (
      !id ||
      !feed ||
      feed === before ||
      !feedAfter(this.#show?.readPosition, feed)
    )
      return false;
    const { row, previous, withdrew, reread } = feedMove(id, before, feed);
    this.#withdrawn = withdrew || (this.#withdrawn && !row);
    // A finished item leaves the active roster and can still be read.
    this.#leftFeed = this.#withdrawn && !follow && !feed.activeWork;
    if (withdrew || detailsChanged(row, previous, this.#show?.row))
      this.#dropDetails();
    return reread;
  }

  #updateReads(id: string | undefined, changed: boolean, connected: boolean) {
    if (workReadReady(this.#state)) {
      if (
        id &&
        !this.#leftFeed &&
        !this.#showSignal &&
        (changed || connected)
      ) {
        this.#retries = 0;
        this.#request(id);
      }
      return;
    }
    this.#confirmed = false;
    this.#cancelReads();
    if (this.#extra && !this.#extra.item) this.#extra = undefined;
  }

  dispose(): void {
    this.#clearOpenConfirmation();
    this.#cancelReads();
    this.#id = undefined;
    this.#dropDetails();
    this.#actions.dispose();
    this.#merge.dispose();
    this.#rounds.dispose();
    this.#diff.dispose();
    this.#publication.dispose();
  }

  #cancelReads(): void {
    clearTimeout(this.#again);
    this.#showSignal?.abort();
    this.#extraSignal?.abort();
    this.#showSignal = undefined;
    this.#extraSignal = undefined;
  }

  #request(id: string): void {
    clearTimeout(this.#again);
    this.#askedAt = this.#state.now;
    const controller = new AbortController();
    this.#showSignal = controller;
    const asked = performance.now();
    const askedAgainst = completeFeed(this.#state);
    // The Hub's own wait holds for every read, also one a feed change starts.
    const waitMs = Math.max(
      asked - this.#asked < STEADY_MS ? STEADY_MS : 0,
      this.#notBefore - asked,
    );
    this.#asked = asked;
    void (waitMs > 0 ? pause(waitMs) : Promise.resolve())
      .then(() => {
        controller.signal.throwIfAborted();
        return this.#viewer.show(id, controller.signal);
      })
      .then((show) => {
        if (controller.signal.aborted) return;
        this.#showSignal = undefined;
        this.#message = undefined;
        const feed = completeFeed(this.#state);
        const row = feed?.rows.get(id);
        const withdrawn =
          this.#withdrawn ||
          (askedAgainst?.rows.has(id) === true && !row && feed !== undefined);
        const shown = viewRow(
          show.row,
          row,
          show.readPosition,
          feed,
          withdrawn,
        );
        if (shown === show.row || (shown && sameVersion(shown, show.row))) {
          this.#show = show;
          this.#confirmed = true;
          this.#withdrawn = false;
          this.#retries = 0;
        } else if (shown || feed?.activeWork)
          this.#askLater(id, new ViewerError("superseded"));
        this.#render();
        if (this.#openConfirmed(id))
          this.#publication.update(this.#state, this.#route, id);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.#showSignal = undefined;
        if (error instanceof ViewerError && error.code === "not-found") {
          this.#show = undefined;
          this.#confirmed = false;
          this.#withdrawn = true;
        }
        this.#message = diagnostic(error, "Work details unavailable.");
        // The feed lists it still, or again: one of the two answers is older.
        const listed =
          this.#withdrawn && completeFeed(this.#state)?.rows.has(id);
        this.#askLater(id, listed ? new ViewerError("superseded") : error);
        this.#render();
      });
  }

  /** Nothing else asks again for an item that is not in the feed, so a Hub that
   * was only slow or away would leave its page unavailable. */
  #askLater(id: string, error: unknown): void {
    this.#notBefore = performance.now() + hubWaitMs(error);
    const waitMs = passingMs(error, this.#retries);
    if (waitMs === undefined) return;
    this.#retries += 1;
    this.#again = setTimeout(() => this.#request(id), waitMs);
  }

  #loadExtra(id: string, key: string, kind: "thread" | "receipt"): void {
    if (this.#viewer.state.phase !== "live") return;
    this.#extraSignal?.abort();
    const controller = new AbortController();
    this.#extraSignal = controller;
    this.#extra = { key };
    this.#render();
    const request =
      kind === "thread"
        ? this.#viewer.thread({ workId: id, threadId: key }, controller.signal)
        : this.#viewer.receipt(
            { workId: id, receiptId: key },
            controller.signal,
          );
    void request
      .then((item) => {
        if (controller.signal.aborted) return;
        this.#extraSignal = undefined;
        const row = this.#state.view?.rows.get(id) ?? this.#show?.row;
        this.#extra =
          item.repoId === row?.repoId
            ? { key, item }
            : { key, message: "Detail unavailable." };
        this.#render();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.#extraSignal = undefined;
        this.#extra = {
          key,
          message: diagnostic(error, "Detail unavailable."),
        };
        this.#render();
      });
  }

  #more(id: string, show: Detail): HTMLElement {
    const area = h("section", "detail-section");
    const live = this.#state.phase === "live";
    const enoughScope =
      this.#state.authority?.capabilities.includes("fleet.read") &&
      this.#state.authority.fleetScope !== "none";
    const threads = show.threads ?? [];
    const receipts = enoughScope ? (show.receiptIds ?? []) : [];
    const action = (key: string, label: string, kind: "thread" | "receipt") => {
      const inspect = button(label, "button subtle");
      inspect.dataset.focus = `${kind}-${key}`;
      inspect.disabled = !live;
      inspect.addEventListener("click", () => this.#loadExtra(id, key, kind));
      return inspect;
    };
    if (threads.length) {
      area.append(
        h("h3", "", "Review threads"),
        h(
          "ul",
          "detail-actions",
          ...threads.map((thread) =>
            h(
              "li",
              "",
              action(
                thread.threadId,
                `${thread.status === "resolved" ? "Resolved" : "Open"} · ${thread.threadId}`,
                "thread",
              ),
            ),
          ),
        ),
      );
    }
    if (receipts.length) {
      area.append(
        h("h3", "", "Receipts"),
        h(
          "ul",
          "detail-actions",
          ...receipts.map((receiptId) =>
            h("li", "", action(receiptId, receiptId, "receipt")),
          ),
        ),
      );
    }
    if (this.#extra) area.append(extraDetails(this.#extra));
    area.hidden = area.childElementCount === 0;
    return area;
  }

  /** The way back to the list. Beside it, an open item has nothing to close. */
  #back(): HTMLElement {
    const { section, epicId, tab } = this.#route;
    const to = (text: string, href: string) => link(text, href, "detail-back");
    if (tab) return to("← Merges", inboxHref(tab));
    if (section === "merge")
      return to("← All pull requests", relayHref("merge"));
    if (section !== "work")
      return link(
        "Close",
        relayHref(section, undefined, epicId),
        "button subtle",
      );
    const ended = endedAtAddress();
    if (ended) return to("← These items", endedHref(ended));
    return workGroupAtAddress() === "outside"
      ? to("← In progress outside Jig", outsideWorkHref())
      : to("← All work", relayHref("work"));
  }

  #heading(): HTMLElement {
    const back = this.#back();
    back.dataset.focus = "close-detail";
    return h("div", "detail-top", this.#route.workId && back);
  }

  /** A fact under its name, open once a person asks for it. */
  #fold({ name, time, note }: TimeFact): HTMLElement {
    const summary = h("summary", "", `${name} · `, time);
    summary.dataset.focus = `fold-${name}`;
    const fold = h("details", "detail-fold", summary, h("p", "muted", note));
    fold.open = this.#opened.has(name);
    fold.addEventListener("toggle", () => {
      if (fold.open) this.#opened.add(name);
      else if (fold.isConnected) this.#opened.delete(name);
    });
    return fold;
  }

  /** A pull request as Merge shows it. Its history is a step away in Work. */
  #renderPull(
    row: ViewerRowUpdate,
    status: MergeStatus,
    committed: boolean,
  ): void {
    const state = this.#state;
    const ready = status === "ready";
    const host = hostText(row, state);
    const approval = approvalSummary(row, state, committed);
    const approved = approval?.textContent === approvedByForge;
    const notYours = this.#route.tab && whyNotYours(row, state);
    replaceWithFocus(
      this.#body,
      ...[
        this.#heading(),
        h(
          "div",
          "detail-identity merge-pick eyebrow",
          h("span", "", this.#pick),
          h(
            "span",
            "",
            host && `${host} · `,
            repoName(row.repoId, false, state.view?.repoIcons),
          ),
        ),
        h("h2", "", row.title ?? recordId(row)),
        mergeIdentity(row),
        mergeStanding(row, ready, state.now),
        notYours ? h("p", "merge-origin merge-why", notYours) : undefined,
        ...readyReason(row, state.now),
        ready || !row.reason || this.#merge.showsUnanswered
          ? undefined
          : reasonText(row.reason),
        this.#merge.root,
        ready ? mergeProof(row, approved) : undefined,
        ready && approved ? undefined : approval,
        sizeOf(row),
        elsewhere(row, this.#route, status, state),
        ...(ready
          ? mergeImpact(
              row,
              state.view?.rows ?? new Map(),
              state.now,
              !state.current ||
                state.view?.listed !== undefined ||
                !!state.view?.health.degradedSources.length,
            )
          : []),
      ].filter((part) => part !== undefined),
    );
  }

  #renderRecord(
    row: ViewerRowUpdate,
    status: MergeStatus,
    committed: boolean,
  ): void {
    const heading = this.#heading();
    if (this.#route.section === "merge") {
      this.#renderPull(row, status, committed);
      this.#later.replaceChildren();
      return;
    }
    const detail = this.#show;
    const content = [
      heading,
      recordIntroduction(row, this.#route, status, this.#state),
      recordFacts(row, this.#state, committed, detail),
      ...[sizeOf(row)].filter((line) => line !== undefined),
      ...timeFacts(row, this.#state.now).map((fact) => this.#fold(fact)),
      linkedRecords(row, this.#state.view?.repoIcons),
    ];
    const later: HTMLElement[] = [];
    if (detail?.approvalHistory)
      later.push(approvalTimeline(row, detail.approvalHistory));
    if (detail) later.push(this.#more(row.workId, detail));
    if (this.#message) later.push(notice(this.#message));
    replaceWithFocus(this.#body, ...content);
    replaceWithFocus(this.#later, ...later);
    // Below Hold, Stop and Dispatch, so none of them moves when it appears.
    if (this.#merge.root.parentElement !== this.root)
      this.#actions.root.after(this.#merge.root);
  }

  /** What merging this would touch, which changes as others' evidence ages. */
  #affected(row: ViewerRowUpdate | undefined): string[] {
    const { view, now } = this.#state;
    if (this.#route.section !== "merge" || !row || !view) return [];
    return Object.values(othersReady(row, view.rows, now))
      .flat()
      .map(({ workId }) => workId);
  }

  /** Work asks only about an open pull request, and a ready one is merged on
   * the Merge page. A Hub without feeds has no such page to ask for. */
  #mergeTarget(row: ViewerRowUpdate | undefined) {
    if (row?.prNumber === undefined) return undefined;
    const { workId, repoId, prNumber, url = null } = row;
    const target = {
      workId,
      repoId,
      prNumber,
      url,
      unanswered: unansweredMerge(row),
    };
    if (this.#route.tab) {
      const pullAt = (id: string) => inboxHref("merges", id);
      return { ...target, at: pullAt(workId), pullAt };
    }
    if (this.#route.section === "merge") return target;
    const isOpen = mergeStatus(row, this.#state.now) !== undefined;
    return this.#route.section === "work" &&
      isOpen &&
      this.#state.view?.listed === undefined
      ? { ...target, mergedAt: relayHref("merge", workId) }
      : undefined;
  }

  #syncPanels(state: LiveState, row: ViewerRowUpdate | undefined): void {
    this.#merge.update(state, this.#mergeTarget(row));
    this.#diff.update(state, this.#route.section === "work" ? row : undefined);
    this.#rounds.update(
      state,
      row?.prNumber !== undefined ? row.workId : undefined,
      row?.reviewRounds,
    );
  }

  #paintActions(visible: ViewerRowUpdate | undefined): void {
    const { view, current } = this.#state;
    const fromFeed = this.#id ? view?.rows.get(this.#id) : undefined;
    const onDemand = current && view?.activeWork ? this.#show?.row : undefined;
    const shown =
      this.#route.section !== "merge" &&
      (fromFeed || onDemand || this.#openConfirmed(this.#id))
        ? visible
        : undefined;
    this.#actions.update(this.#state, shown);
  }

  #openConfirmed(id: string | undefined): boolean {
    return (
      this.#state.parallelWork === true && this.#viewer.openWork.confirmed(id)
    );
  }

  #clearOpenConfirmation(): void {
    if (this.#state.parallelWork)
      this.#viewer.openWork.set(undefined, this.#state.scopeEpoch);
  }

  #displayedRow(
    fromFeed: ViewerRowUpdate | undefined,
  ): ViewerRowUpdate | undefined {
    const local = this.#show;
    return local
      ? viewRow(
          local.row,
          fromFeed,
          local.readPosition,
          completeFeed(this.#state),
          this.#withdrawn,
        )
      : this.#withdrawn
        ? undefined
        : fromFeed;
  }

  #markConfirmed(row: ViewerRowUpdate | undefined): void {
    const position =
      this.#confirmed && this.#show?.row === row
        ? this.#show?.readPosition
        : undefined;
    if (this.#state.parallelWork)
      this.#viewer.openWork.set(
        position ? row : undefined,
        this.#state.scopeEpoch,
      );
    markWorkConfirmed(this.root, position, this.#state);
  }

  #render(): void {
    const id = this.#id;
    this.root.hidden = !id;
    if (!id) {
      this.#clearOpenConfirmation();
      this.#paintActions(undefined);
      markWorkConfirmed(this.root, undefined, this.#state);
      this.#syncPanels(this.#state, undefined);
      this.#body.replaceChildren();
      this.#later.replaceChildren();
      this.#key = "";
      return;
    }
    const state = this.#state;
    const fromFeed = state.view?.rows.get(id);
    const row = this.#displayedRow(fromFeed);
    this.#markConfirmed(row);
    this.#paintActions(row);
    const status = row ? mergeStatus(row, state.now) : undefined;
    this.#syncPanels(state, row);
    const approval = row && currentApproval(row);
    const key = JSON.stringify([
      id,
      state.dataVersion,
      state.scopeEpoch,
      state.phase,
      state.current,
      state.view?.listed !== undefined,
      this.#route,
      this.#pick,
      status,
      this.#merge.showsUnanswered,
      this.#affected(row),
      this.#route.tab && row && whyNotYours(row, state),
      (approval?.expiresAtMs ?? 0) > state.now,
      this.#show,
      this.#extra,
      this.#message,
      !!this.#showSignal,
    ]);
    if (key === this.#key) {
      tick(this.#body, state.now);
      tick(this.#later, state.now);
      return;
    }
    this.#key = key;
    if (row) this.#renderRecord(row, status, fromFeed !== undefined);
    else {
      const message =
        this.#message ??
        (this.#showSignal
          ? "Loading work details…"
          : "Work details unavailable.");
      replaceWithFocus(this.#body, this.#heading(), notice(message));
      this.#later.replaceChildren();
    }
  }
}
