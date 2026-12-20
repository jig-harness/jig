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
import { PublicationReview } from "./publication-review.ts";
import { diagnostic } from "./protocol.ts";
import {
  approvalSummary,
  approvalTimeline,
  linkedRecords,
  progress,
  pullFacts,
  reasonText,
  recordId,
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
  return status === "ready" || status === "checking";
}

function recordIntroduction(
  row: ViewerRowUpdate,
  route: Route,
  status: MergeStatus,
  now: number,
  listed: boolean,
): HTMLElement {
  const main = h(
    "div",
    "detail-intro",
    h("p", "mono", row.repoId, " · ", recordId(row)),
    h("h2", "", row.title ?? recordId(row)),
    statusBadges(row, now, listed),
    progress(row),
    row.reason && reasonText(row.reason),
    row.url &&
      sourceLink(
        row.prNumber === undefined ? "Open the issue" : "Open the pull request",
        row.url,
      ),
    h("p", "muted", "Updated ", timestamp(row.updatedAtMs)),
  );
  if (row.epicId && route.section !== "epic") {
    main.append(
      link(
        "Epic progress",
        relayHref("epic", undefined, row.epicId),
        "inline-link",
      ),
    );
  }
  if (route.section === "merge") {
    main.append(
      link("View in Work", relayHref("work", row.workId), "inline-link"),
    );
  } else if (!listed && inMergeQueue(status)) {
    main.append(
      link("View in Merge", relayHref("merge", row.workId), "inline-link"),
    );
  }
  return main;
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
    pullFacts(row),
    approvalSummary(row, state, committed),
    detail?.activeAttempt != null &&
      h("p", "", `Active attempt ${detail.activeAttempt}`),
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
  #state: LiveState;
  #route: Route = { section: "work" };
  #id: string | undefined;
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

  update(state: LiveState, route: Route, defaultId?: string): void {
    const id = route.workId ?? defaultId;
    const changed =
      id !== this.#id ||
      state.dataVersion !== this.#state.dataVersion ||
      state.scopeEpoch !== this.#state.scopeEpoch;
    const connected = state.phase === "live" && this.#state.phase !== "live";
    if (changed) {
      this.#show = undefined;
      this.#extra = undefined;
      this.#message = undefined;
      this.#copyStatus = "";
    }
    this.#state = state;
    this.#route = route;
    this.#id = id;
    if (changed || (state.phase !== "live" && this.#showSignal))
      this.#cancelReads();
    if (state.phase !== "live") {
      this.#copyStatus = "";
      this.#extraSignal?.abort();
      this.#extraSignal = undefined;
      if (this.#extra && !this.#extra.item) this.#extra = undefined;
    }
    if (id && state.phase === "live" && (changed || connected))
      this.#request(id);
    this.#render();
    this.#actions.update(state, id ? state.view?.rows.get(id) : undefined);
    this.#publication.update(state, route, id);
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
    void this.#viewer
      .show(id, controller.signal)
      .then((show) => {
        if (controller.signal.aborted) return;
        this.#showSignal = undefined;
        const row = this.#state.view?.rows.get(id);
        if (
          !row ||
          (row.repoId === show.row.repoId &&
            row.evidenceRevision === show.row.evidenceRevision)
        ) {
          this.#show = show;
        }
        this.#render();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.#showSignal = undefined;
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

  #mergeCommand(row: ViewerRowUpdate, command: string): HTMLElement {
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
    const target = row.mergeTarget;
    return h(
      "section",
      "detail-section desktop-command",
      h("h3", "", "Merge command"),
      target &&
        h(
          "p",
          "muted",
          `Head ${target.headSha.slice(0, 12)} · ${target.baseRef} at ${target.baseSha.slice(0, 12)}`,
        ),
      preview,
      copy,
      feedback,
    );
  }

  #heading(): HTMLElement {
    const heading = h(
      "div",
      "detail-top",
      this.#route.workId &&
        link(
          "Close",
          relayHref(this.#route.section, undefined, this.#route.epicId),
          "button subtle",
        ),
    );
    heading.firstElementChild?.setAttribute("data-focus", "close-detail");
    return heading;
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
    const detail = this.#show;
    const content = [
      heading,
      recordIntroduction(
        row,
        this.#route,
        status,
        this.#state.now,
        this.#state.view?.listed !== undefined,
      ),
      recordFacts(row, this.#state, committed, detail),
      linkedRecords(row),
    ];
    if (command) content.push(this.#mergeCommand(row, command));
    if (detail?.approvalHistory)
      content.push(approvalTimeline(row, detail.approvalHistory));
    if (detail) content.push(this.#more(row.workId, detail));
    if (this.#message) content.push(notice(this.#message));
    replaceWithFocus(this.#body, ...content);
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
      this.#route,
      status,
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
