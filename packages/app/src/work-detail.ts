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
import { isPhone } from "./device.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import {
  currentApproval,
  desktopCommand,
  type MergeStatus,
  mergeStatus,
} from "./merge-evidence.ts";
import {
  mergeIdentity,
  mergeImpact,
  mergeProof,
  mergeStanding,
} from "./merge-detail.ts";
import { othersReady } from "./merge-order.ts";
import { PublicationReview } from "./publication-review.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import { displayHost, visibleHosts } from "./query.ts";
import {
  approvalSummary,
  approvedByForge,
  approvalTimeline,
  linkedRecords,
  progress,
  pullFacts,
  reasonText,
  recordId,
  recordLinks,
  statusBadges,
} from "./record-presentation.ts";
import { relayHref, type Route } from "./routes.ts";
import type { WorkActions } from "./work-actions.ts";

type Detail = WorkShowReply["payload"];
type Extra = FeedReceiptGetReply["payload"] | FeedThreadGetReply["payload"];

function commandFor(
  state: LiveState,
  row: ViewerRowUpdate,
): string | undefined {
  return desktopCommand(row, state.now, {
    live:
      state.phase === "live" &&
      navigator.onLine &&
      document.visibilityState === "visible",
    phone: isPhone(),
    canOperate:
      state.authority?.principalKind === "human" &&
      state.authority.capabilities.includes("work.operate"),
  });
}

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
    item?.summary && h("p", "", item.summary),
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
  if (!row.hostId) return undefined;
  const host = visibleHosts(state).find(({ hostId }) => hostId === row.hostId);
  return host?.displayName ?? "On a host";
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
  if (row.epicId && route.section !== "epic")
    add("Epic progress →", relayHref("epic", undefined, row.epicId));
  links.hidden = links.childElementCount === 0;
  return links;
}

function recordIntroduction(
  row: ViewerRowUpdate,
  route: Route,
  status: MergeStatus,
  state: LiveState,
): HTMLElement {
  return h(
    "div",
    "detail-intro",
    h(
      "div",
      "detail-identity",
      h(
        "span",
        "eyebrow",
        [row.repoId, hostText(row, state)].filter(Boolean).join(" · "),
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
        h("code", "", `+${additions ?? "?"} −${deletions ?? "?"}`),
      );
}

/** Passing over rows with a held key asks the Hub only where it rests. */
const STEADY_MS = 150;
const steady = () => new Promise((resolve) => setTimeout(resolve, STEADY_MS));

/** Whether two reads describe one version of an item. */
function sameVersion(row: ViewerRowUpdate, other: ViewerRowUpdate): boolean {
  return (
    row.repoId === other.repoId &&
    row.evidenceRevision === other.evidenceRevision &&
    row.state === other.state &&
    row.updatedAtMs === other.updatedAtMs &&
    row.closedAtMs === other.closedAtMs
  );
}

export class WorkDetail {
  readonly root = h("aside", "work-detail");
  readonly #body = h("div", "detail-body");
  readonly #viewer: LiveViewer;
  readonly #actions: WorkActions;
  readonly #publication: PublicationReview;
  #show: Detail | undefined;
  #extra: { key: string; item?: Extra; message?: string } | undefined;
  #showSignal: AbortController | undefined;
  #extraSignal: AbortController | undefined;
  #message: string | undefined;
  #copyStatus = "";
  /** Which of the closed facts a person has opened, kept as records change. */
  readonly #opened = new Set<string>();
  #state: LiveState;
  #route: Route = { section: "work" };
  #pick = "";
  #id: string | undefined;
  #leftFeed = false;
  /** When the last details were asked for. */
  #asked = Number.NEGATIVE_INFINITY;
  #key = "";

  constructor(viewer: LiveViewer, actions: WorkActions) {
    this.#viewer = viewer;
    this.#actions = actions;
    this.#publication = new PublicationReview(viewer);
    this.#body.tabIndex = -1;
    this.root.append(this.#body, this.#publication.root, actions.root);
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
    const changed = this.#forget(state, id);
    const connected = state.phase === "live" && this.#state.phase !== "live";
    this.#state = state;
    this.#route = route;
    this.#pick = pick;
    this.#id = id;
    if (changed || (state.phase !== "live" && this.#showSignal))
      this.#cancelReads();
    if (state.phase !== "live") {
      this.#copyStatus = "";
      this.#extraSignal?.abort();
      this.#extraSignal = undefined;
      if (this.#extra && !this.#extra.item) this.#extra = undefined;
    }
    if (
      id &&
      !this.#leftFeed &&
      state.phase === "live" &&
      (changed || connected)
    )
      this.#request(id);
    this.#render();
    const committed = id ? state.view?.rows.get(id) : undefined;
    this.#actions.update(state, committed);
    this.#publication.update(state, route, committed?.workId);
  }

  /** Drops what a change makes stale, and says whether anything changed. */
  #forget(state: LiveState, id: string | undefined): boolean {
    const moved =
      id !== this.#id || state.scopeEpoch !== this.#state.scopeEpoch;
    const changed = moved || state.dataVersion !== this.#state.dataVersion;
    const row = id ? state.view?.rows.get(id) : undefined;
    const previous = id ? this.#state.view?.rows.get(id) : undefined;
    // Keep an item opened by a direct link readable. Once its feed row
    // disappears, wait for that row to return before asking again.
    this.#leftFeed =
      !moved && !row && (this.#leftFeed || previous !== undefined);
    const shown = this.#show?.row;
    if (
      moved ||
      this.#leftFeed ||
      (row && shown && !sameVersion(row, shown)) ||
      (row && previous && row.reason !== previous.reason)
    )
      this.#show = undefined;
    if (changed) {
      this.#extra = undefined;
      this.#message = undefined;
      this.#copyStatus = "";
    }
    return changed;
  }

  dispose(): void {
    this.#cancelReads();
    this.#actions.dispose();
    this.#publication.dispose();
  }

  #cancelReads(): void {
    this.#showSignal?.abort();
    this.#extraSignal?.abort();
    this.#showSignal = undefined;
    this.#extraSignal = undefined;
  }

  #request(id: string): void {
    const controller = new AbortController();
    this.#showSignal = controller;
    const asked = performance.now();
    const held = asked - this.#asked < STEADY_MS;
    this.#asked = asked;
    void (held ? steady() : Promise.resolve())
      .then(() => {
        controller.signal.throwIfAborted();
        return this.#viewer.show(id, controller.signal);
      })
      .then((show) => {
        if (controller.signal.aborted) return;
        this.#showSignal = undefined;
        const row = this.#state.view?.rows.get(id);
        if (!row || sameVersion(row, show.row)) this.#show = show;
        this.#render();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.#showSignal = undefined;
        if (error instanceof ViewerError && error.code === "not-found")
          this.#show = undefined;
        this.#message = diagnostic(error, "Work details unavailable.");
        this.#render();
      });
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

  #mergeCommand(command: string, row: ViewerRowUpdate): HTMLElement {
    const preview = h("code", "command-text", command);
    const copy = button("Copy command", "button primary");
    copy.dataset.focus = "copy-merge";
    const feedback = h("p", "muted", this.#copyStatus);
    feedback.setAttribute("role", "status");
    const permitted = () => {
      const state = this.#viewer.state;
      const current = state.view?.rows.get(row.workId);
      return (
        current &&
        current.evidenceRevision === row.evidenceRevision &&
        commandFor(state, current) === command
      );
    };
    copy.addEventListener("click", () => {
      if (!permitted()) return;
      const selected = () => {
        if (!permitted() || !preview.isConnected) return;
        const range = document.createRange();
        range.selectNodeContents(preview);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        this.#copyStatus = "Command selected for copying.";
        feedback.textContent = this.#copyStatus;
      };
      if (!navigator.clipboard) {
        selected();
        return;
      }
      void navigator.clipboard.writeText(command).then(() => {
        if (!permitted() || !preview.isConnected) return;
        this.#copyStatus = "Command copied.";
        feedback.textContent = this.#copyStatus;
      }, selected);
    });
    return h(
      "section",
      "desktop-command",
      h("h3", "eyebrow", "Merge command"),
      preview,
      copy,
      feedback,
    );
  }

  #heading(): HTMLElement {
    const { section, workId, epicId } = this.#route;
    // These have an item open beside their list, and nothing to close.
    const back =
      section === "work" || section === "merge"
        ? link(
            section === "work" ? "← All work" : "← All pull requests",
            relayHref(section),
            "detail-back",
          )
        : link("Close", relayHref(section, undefined, epicId), "button subtle");
    back.dataset.focus = "close-detail";
    return h("div", "detail-top", workId && back);
  }

  /** A fact under its name, open once a person asks for it. */
  #fold(name: string, value: string, note: string): HTMLElement {
    const summary = h("summary", "", `${name} · ${value}`);
    summary.dataset.focus = `fold-${name}`;
    const fold = h("details", "detail-fold", summary, h("p", "muted", note));
    fold.open = this.#opened.has(name);
    fold.addEventListener("toggle", () => {
      if (fold.open) this.#opened.add(name);
      else if (fold.isConnected) this.#opened.delete(name);
    });
    return fold;
  }

  /** What the design has a place for and no Hub reports yet. */
  #unreported(row: ViewerRowUpdate): HTMLElement[] {
    return [
      ...(row.hostId
        ? [
            this.#fold(
              "Time since pickup",
              "Unknown",
              "The Hub does not report when work was picked up, or how long it was active, stalled or waiting.",
            ),
          ]
        : []),
    ];
  }

  /** A pull request as Merge shows it. Its history is a step away in Work. */
  #renderPull(
    row: ViewerRowUpdate,
    status: MergeStatus,
    command: string | undefined,
    committed: boolean,
  ): void {
    const state = this.#state;
    const ready = status === "ready";
    const approval = approvalSummary(row, state, committed);
    const approved = approval?.textContent === approvedByForge;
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
            [hostText(row, state), row.repoId].filter(Boolean).join(" · "),
          ),
        ),
        h("h2", "", row.title ?? recordId(row)),
        mergeIdentity(row),
        mergeStanding(
          row,
          status,
          approved,
          command ? this.#mergeCommand(command, row) : undefined,
        ),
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
    command: string | undefined,
    committed: boolean,
  ): void {
    const heading = this.#heading();
    if (this.#route.section === "merge" && !inMergeQueue(status)) {
      replaceWithFocus(
        this.#body,
        heading,
        notice("This pull request has left the merge queue."),
        link("View in Work", relayHref("work", row.workId), "button subtle"),
      );
      return;
    }
    if (this.#route.section === "merge") {
      this.#renderPull(row, status, command, committed);
      return;
    }
    const detail = this.#show;
    const content = [
      heading,
      recordIntroduction(row, this.#route, status, this.#state),
      recordFacts(row, this.#state, committed, detail),
      ...[sizeOf(row)].filter((line) => line !== undefined),
      ...this.#unreported(row),
      linkedRecords(row),
    ];
    if (detail?.approvalHistory)
      content.push(approvalTimeline(row, detail.approvalHistory));
    if (detail) content.push(this.#more(row.workId, detail));
    if (this.#message) content.push(notice(this.#message));
    replaceWithFocus(this.#body, ...content);
  }

  /** What merging this would touch, which changes as others' evidence ages. */
  #affected(row: ViewerRowUpdate | undefined): string[] {
    const { view, now } = this.#state;
    if (this.#route.section !== "merge" || !row || !view) return [];
    return Object.values(othersReady(row, view.rows, now))
      .flat()
      .map(({ workId }) => workId);
  }

  #render(): void {
    const id = this.#id;
    this.root.hidden = !id;
    if (!id) {
      this.#body.replaceChildren();
      this.#key = "";
      return;
    }
    const state = this.#state;
    const fromFeed = state.view?.rows.get(id);
    const row = fromFeed ?? (state.view ? this.#show?.row : undefined);
    const status = row ? mergeStatus(row, state.now) : undefined;
    const command =
      fromFeed && this.#route.section === "merge"
        ? commandFor(state, fromFeed)
        : undefined;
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
      this.#affected(row),
      command,
      (approval?.expiresAtMs ?? 0) > state.now,
      this.#show,
      this.#extra,
      this.#message,
      !!this.#showSignal,
    ]);
    if (key === this.#key) return;
    this.#key = key;
    if (row) this.#renderRecord(row, status, command, fromFeed !== undefined);
    else {
      const message =
        this.#message ??
        (this.#showSignal
          ? "Loading work details…"
          : "Work details unavailable.");
      replaceWithFocus(this.#body, this.#heading(), notice(message));
    }
  }
}
