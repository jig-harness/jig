// Scope: the Inbox. Items waiting for a person appear in priority order
// (escalated writes, publications waiting for approval, handed-off rounds and
// follow-ups, merge-ready pull requests, then remaining items), apart from
// structured questions and answers sent from this page.
import type {
  ViewerDecision,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { h, link, notice, paint, replaceWithFocus } from "./dom.ts";
import { HubActions } from "./hub-actions.ts";
import { icon, type IconName } from "./icons.ts";
import {
  cardHead,
  type Entry,
  entryRow,
  evidence,
  guidanceOf,
  inboxRank,
  optionField,
  type Origin,
  originOf,
  stageOf,
  stageText,
  titleOf,
} from "./inbox-card.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { answerRepo, type PersonalWrites } from "./personal-write.ts";
import { prose, proseLine } from "./prose.ts";
import { PublicationReview } from "./publication-review.ts";
import { relayHref } from "./routes.ts";
import { SendPanel } from "./send-panel.ts";
import { stable } from "./stable.ts";
import { answerable, orderedOptions } from "./structured-answer.ts";
import { hostText } from "./work-detail.ts";

const PENDING =
  "Waiting for the station to report what it did. This shows only that GitHub has the answer.";
const UNCOVERED_QUESTIONS =
  "Not covered yet. This Hub does not collect agent questions yet, so open questions are not shown here.";
const PARTIAL_EMPTY = "Unknown while source coverage is partial.";
const INBOX_TRUNCATED = "inbox:truncated";
const TRUNCATED_NOTICE =
  "Showing the first 200 waiting items by priority. Additional lower-priority items are not shown here.";
const UNCONFIRMED_NOTICE =
  "Saved on this device. Waiting for the Hub to confirm whether this item still waits for you.";

type RetryRead = {
  key: string;
  controller: AbortController;
  row?: ViewerRowUpdate;
};

type Group = {
  readonly id: "answers" | "actions" | "outcomes";
  readonly title: string;
  readonly sign: IconName;
  readonly entries: readonly Entry[];
  /** What the group says when it has nothing, if it stands even then. */
  readonly empty?: string;
  /** Whether the Hub reports such items completely, so none means zero. */
  readonly known?: boolean;
};

/** Work that waits for a decision while the Hub sends no Inbox item covering
 * that wait (approvals and handed-off rounds are covered by their Inbox items). */
export function unasked(view: LiveState["view"]): ViewerRowUpdate[] {
  const known = new Set(
    [...(view?.inbox.values() ?? [])]
      .filter(
        ({ category }) =>
          category === "needs-decision" ||
          category === "review-ready" ||
          category === "budget-exhausted",
      )
      .map(({ workId }) => workId),
  );
  return [...(view?.rows.values() ?? [])].filter(
    ({ workId, blockerKinds }) =>
      blockerKinds?.includes("human-decision") && !known.has(workId),
  );
}

function unaskedLine(waiting: readonly ViewerRowUpdate[]): HTMLElement[] {
  const [first, ...more] = waiting;
  if (!first) return [];
  const open = ({ workId }: ViewerRowUpdate, words: string) => {
    const node = link(words, relayHref("work", workId));
    node.dataset.focus = `unasked ${workId}`;
    return node;
  };
  if (!more.length)
    return [
      h(
        "p",
        "inbox-unasked",
        `“${first.title ?? first.workId}” waits for a person, and the Hub sends no question for it. `,
        open(first, "Open it in Work"),
      ),
    ];
  return [
    h(
      "div",
      "inbox-unasked",
      h(
        "p",
        "",
        `${waiting.length} items in Work wait for a person, and the Hub sends no question for them.`,
      ),
      h(
        "ul",
        "",
        ...waiting.map((row) =>
          h("li", "", open(row, row.title ?? row.workId)),
        ),
      ),
    ),
  ];
}

function retryable(item: ViewerInboxItem | undefined): item is ViewerInboxItem {
  return (
    item?.category === "budget-exhausted" &&
    (item.inboxId.startsWith("exhausted:") ||
      item.inboxId.startsWith("followup:"))
  );
}

function releasable(
  item: ViewerInboxItem | undefined,
): item is ViewerInboxItem {
  return (
    item?.category === "budget-exhausted" && item.inboxId.startsWith("refused:")
  );
}

function byUrgency(a: ViewerInboxItem, b: ViewerInboxItem): number {
  return (
    inboxRank(a) - inboxRank(b) ||
    a.createdAtMs - b.createdAtMs ||
    (a.inboxId < b.inboxId ? -1 : a.inboxId > b.inboxId ? 1 : 0)
  );
}

function byTime(a: ViewerInboxItem, b: ViewerInboxItem): number {
  return (
    a.createdAtMs - b.createdAtMs ||
    (a.inboxId < b.inboxId ? -1 : a.inboxId > b.inboxId ? 1 : 0)
  );
}

function buildGroups(
  questions: readonly Entry[],
  actions: readonly Entry[],
  outcomes: readonly Entry[],
  degraded: boolean,
  truncated: boolean,
  asks: boolean,
  kept: boolean,
): readonly Group[] {
  const answersGroup: Group = {
    id: "answers",
    title: "Needs your answer",
    sign: "question",
    entries: questions,
    known: asks && !degraded && !kept,
    empty: degraded
      ? PARTIAL_EMPTY
      : asks
        ? "No open requests in this view."
        : UNCOVERED_QUESTIONS,
  };
  const actionsGroup: Group = {
    id: "actions",
    title: "Needs your action",
    sign: "warning",
    entries: actions,
    known: !degraded && !truncated && !kept,
    ...(actions.length === 0 && degraded ? { empty: PARTIAL_EMPTY } : {}),
  };
  const outcomesGroup: Group = {
    id: "outcomes",
    title: "Recent outcomes",
    sign: "clock",
    entries: outcomes,
    empty: "Answers you send from this page appear here.",
  };
  return actions.length > 0 && questions.length === 0
    ? [actionsGroup, answersGroup, outcomesGroup]
    : [answersGroup, actionsGroup, outcomesGroup];
}

export class InboxView {
  readonly root = h("section", "list-column inbox-list");
  readonly detail = h("aside", "work-detail");
  readonly #writes: PersonalWrites;
  readonly #viewer: LiveViewer | undefined;
  #retryRead: RetryRead | undefined;
  readonly #send: SendPanel;
  readonly #publication: PublicationReview | undefined;
  readonly #actions: HubActions | undefined;
  #state: LiveState;
  #item: ViewerInboxItem | undefined;
  /** The item that stands open without a choice, kept while it is here so
   * that an answer's receipt is not replaced by the next item. */
  #first: string | undefined;
  /** The Hub has sent a framed question in the current scope epoch. One that
   * sends none at all does not cover structured questions yet. */
  #asks = false;
  #scopeEpoch = 0;
  readonly #top = h("div", "detail-top");
  readonly #back = link("← Inbox", relayHref("inbox"), "detail-back");
  readonly #stage = h("span", "");
  readonly #origin = h("div", "inbox-origin");
  #optionId: string | undefined;
  #note = h("input");
  #cardKey = "";

  constructor(state: LiveState, writes: PersonalWrites, viewer?: LiveViewer) {
    this.#state = state;
    this.#scopeEpoch = state.scopeEpoch;
    this.#writes = writes;
    this.#viewer = viewer;
    this.#send = new SendPanel(writes);
    this.#publication = viewer ? new PublicationReview(viewer) : undefined;
    this.#actions = viewer ? new HubActions(viewer) : undefined;
    this.root.tabIndex = -1;
    this.detail.tabIndex = -1;
    this.detail.setAttribute("aria-label", "Inbox item");
    this.#back.dataset.focus = "close-detail";
  }

  update(
    state: LiveState,
    selected: string | undefined,
    opensFirst = false,
  ): void {
    this.#state = state;
    if (state.scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = state.scopeEpoch;
      this.#asks = false;
    }
    const kept = Boolean(state.kept);
    const all = [...(state.view?.inbox.values() ?? [])];
    this.#asks ||= all.some(({ category }) => category === "needs-decision");
    const open = all
      .filter((item) => !this.#writes.answered(item))
      .map(
        (item): Entry => ({
          item,
          stage: kept ? "Unconfirmed" : stageOf(item),
        }),
      );
    // A question asked again or reworded takes its card back from the old answer.
    const asked = new Set(open.map(({ item }) => item.inboxId));
    const outcomes = this.#writes
      .answers()
      .filter(({ item }) => !asked.has(item.inboxId))
      .map(
        ({ item, outcome }): Entry => ({
          item,
          stage: outcome.state === "sent" ? "Answered" : "Outcome unknown",
        }),
      );
    const isDecision = ({ item }: Entry) => item.category === "needs-decision";
    const questions = open
      .filter(isDecision)
      .sort((a, b) => byTime(a.item, b.item));
    const actions = open
      .filter((entry) => !isDecision(entry))
      .sort((a, b) => byUrgency(a.item, b.item));
    const degradedAll = state.view?.health.degradedSources ?? [];
    const truncated = degradedAll.includes(INBOX_TRUNCATED);
    const degraded = degradedAll.some((source) => source !== INBOX_TRUNCATED);
    const actionsFirst = actions.length > 0 && questions.length === 0;
    const entries = actionsFirst
      ? [...actions, ...questions, ...outcomes]
      : [...outcomes, ...questions, ...actions];
    const find = (inboxId: string | undefined) =>
      entries.find(({ item }) => item.inboxId === inboxId);
    const lead = actionsFirst
      ? (actions[0] ?? questions[0])
      : (questions[0] ?? actions[0]);
    if (!find(this.#first)) this.#first = lead?.item.inboxId;
    const shown = selected ?? (opensFirst ? this.#first : undefined);
    this.#renderList(
      buildGroups(
        questions,
        actions,
        outcomes,
        degraded,
        truncated,
        this.#asks,
        kept,
      ),
      shown,
    );
    this.#renderCard(find(shown), shown, selected !== undefined, kept);
  }

  dispose(): void {
    this.#send.cancel();
    this.#publication?.dispose();
    this.#actions?.dispose();
    this.#retryRead?.controller.abort();
  }

  #originOf({ workId }: ViewerInboxItem): Origin {
    const row = this.#state.view?.rows.get(workId);
    return {
      row,
      host: row && hostText(row, this.#state),
      repoIcons: this.#state.view?.repoIcons,
    };
  }

  #renderList(groups: readonly Group[], shown: string | undefined): void {
    const { view, now } = this.#state;
    if (!view) {
      paint(this.root, [notice("Waiting for the Hub feed.")]);
      return;
    }
    const degraded = view.health.degradedSources;
    const truncated = degraded.includes(INBOX_TRUNCATED);
    const sources = degraded.filter((source) => source !== INBOX_TRUNCATED);
    const warnings = [
      ...(truncated ? [notice(TRUNCATED_NOTICE)] : []),
      ...(sources.length
        ? [
            notice(
              `Source coverage is partial (${sources.join(", ")}). Items waiting there may be missing.`,
            ),
          ]
        : []),
    ];
    paint(this.root, [
      ...warnings,
      ...groups
        .filter(({ entries, empty }) => entries.length || empty)
        .map(({ id, title, sign, entries, empty, known = true }) =>
          h(
            "section",
            "",
            h(
              "h2",
              "eyebrow inbox-group",
              icon(sign, 15),
              known ? `${title} · ${entries.length}` : title,
            ),
            entries.length
              ? h(
                  "ul",
                  "inbox-rows",
                  ...entries.map((entry) =>
                    entryRow(entry, this.#originOf(entry.item), {
                      opened: entry.item.inboxId === shown,
                      now,
                    }),
                  ),
                )
              : h("p", "muted", empty),
            ...(id === "answers" ? unaskedLine(unasked(view)) : []),
          ),
        ),
    ]);
  }

  #renderCard(
    entry: Entry | undefined,
    shown: string | undefined,
    chosen: boolean,
    kept: boolean,
  ): void {
    const item = entry?.item;
    const key = JSON.stringify([shown, kept, item && stable(item)]);
    if (key !== this.#cardKey) {
      const reframed =
        item !== undefined && item.inboxId === this.#item?.inboxId;
      this.#cardKey = key;
      this.#item = item;
      this.#optionId = undefined;
      this.detail.hidden = shown === undefined;
      replaceWithFocus(this.detail, ...this.#card(item, reframed, kept));
    }
    paint(this.#top, chosen ? [this.#back] : []);
    if (item) {
      paint(this.#stage, [stageText(entry.stage)]);
      paint(this.#origin, originOf(item, this.#originOf(item), kept));
    }
    this.#syncSettlement(item, kept);
    this.#offer();
  }

  #syncSettlement(item: ViewerInboxItem | undefined, kept: boolean): void {
    const isPublication =
      !kept &&
      item?.category === "review-ready" &&
      item.inboxId.startsWith("publication:");
    const hasActions = !kept && (retryable(item) || releasable(item));
    this.#publication?.update(
      this.#state,
      { section: "inbox", ...(isPublication ? { workId: item.workId } : {}) },
      isPublication ? item.workId : undefined,
    );
    this.#actions?.update(
      this.#state,
      this.#retryRow(hasActions ? item : undefined),
      hasActions ? item.inboxId : undefined,
    );
  }

  /** A closed follow-up can have an Inbox card without an open Work row. */
  #retryRow(item: ViewerInboxItem | undefined): ViewerRowUpdate | undefined {
    const { view, phase, authority, scopeEpoch } = this.#state;
    const row = item && view?.rows.get(item.workId);
    const viewer = this.#viewer;
    const key =
      item &&
      !row &&
      viewer &&
      phase === "live" &&
      authority?.capabilities.includes("work.operate")
        ? JSON.stringify([scopeEpoch, item.inboxId, item.createdAtMs])
        : undefined;
    if (this.#retryRead?.key === key) return row ?? this.#retryRead?.row;
    this.#retryRead?.controller.abort();
    this.#retryRead = undefined;
    if (key && item && viewer) {
      const read: RetryRead = { key, controller: new AbortController() };
      this.#retryRead = read;
      const { signal } = read.controller;
      void viewer
        .show(item.workId, signal)
        .then(({ row: current }) => {
          if (signal.aborted) return;
          read.row = current;
          this.#actions?.update(this.#state, current, item.inboxId);
        })
        .catch(() => undefined);
    }
    return row;
  }

  #cardBody(item: ViewerInboxItem, kept: boolean): HTMLElement[] {
    if (kept) return [notice(UNCONFIRMED_NOTICE)];
    const isDecision = item.category === "needs-decision";
    if (!isDecision) {
      const controls: HTMLElement[] = [];
      if (
        this.#publication &&
        item.category === "review-ready" &&
        item.inboxId.startsWith("publication:")
      )
        controls.push(this.#publication.root);
      if (this.#actions && (retryable(item) || releasable(item)))
        controls.push(this.#actions.root);
      return [h("p", "muted inbox-guidance", guidanceOf(item)), ...controls];
    }
    const read = answerable(item);
    if ("fault" in read) return [notice(read.fault)];
    return [
      this.#form(read.decision),
      this.#send.root,
      h(
        "p",
        "muted inbox-note",
        icon("checked", 16),
        "You answer as yourself. Nothing is sent until you confirm it.",
      ),
    ];
  }

  #card(
    item: ViewerInboxItem | undefined,
    reframed: boolean,
    kept: boolean,
  ): HTMLElement[] {
    const top = this.#top;
    if (!item) return [top, notice("This item is no longer in your Inbox.")];
    const title = titleOf(item);
    const why = item.decision?.framing.call.why;
    const isDecision = item.category === "needs-decision";
    return [
      top,
      h("div", "inbox-line", cardHead(item), this.#stage),
      h(
        "blockquote",
        "inbox-question",
        h("h2", "", ...proseLine(title)),
        ...[why, item.summary].flatMap((text) =>
          text && text !== title ? [prose(text, "muted")] : [],
        ),
      ),
      ...(reframed && isDecision && !kept
        ? [notice("The question changed. Choose again.")]
        : []),
      this.#origin,
      evidence(item),
      ...this.#cardBody(item, kept),
    ];
  }

  #form(decision: ViewerDecision): HTMLElement {
    const { recommended } = decision.framing.call;
    const choices = orderedOptions(decision).map((option) =>
      optionField(option, option.id === recommended, () => {
        this.#optionId = option.id;
        this.#offer();
      }),
    );
    this.#note = h("input");
    this.#note.type = "text";
    this.#note.maxLength = 500;
    this.#note.addEventListener("input", () => this.#offer());
    const { steps } = decision.framing;
    return h(
      "div",
      "answer-form",
      steps.length > 0 && h("h3", "", "Needed whichever you choose"),
      steps.length > 0 &&
        h("ul", "", ...steps.map((step) => h("li", "", prose(step)))),
      h(
        "fieldset",
        "",
        h("legend", "", "Your answer"),
        ...choices,
        h("label", "facet-field", "Note (optional, public)", this.#note),
      ),
    );
  }

  /** Any edit, reframing, lock or lost connection reaches the panel as a new key. */
  #offer(): void {
    const item = this.#state.kept ? undefined : this.#item;
    const read = item && answerable(item);
    if (!read || "fault" in read) {
      this.#send.update(undefined);
      return;
    }
    const subject = this.#writes.answerSubject(item);
    const state = this.#writes.outcome(subject)?.state;
    const settled = state !== undefined && state !== "refused";
    const form = this.detail.querySelector("fieldset");
    if (form) form.disabled = settled;
    const { view, scopeEpoch } = this.#state;
    const listed = view?.inbox.has(item.inboxId);
    const pick = { optionId: this.#optionId ?? "", note: this.#note.value };
    this.#send.update({
      subject,
      key: JSON.stringify([this.#cardKey, pick, scopeEpoch]),
      repo: answerRepo(read.decision) ?? item.repoId,
      fault: this.#optionId ? undefined : "Choose an option to continue.",
      action: "Preview answer",
      prepare: (signal) => this.#writes.prepareAnswer(item, pick, signal),
      pending: listed
        ? PENDING
        : `The Hub no longer lists this question. ${PENDING}`,
    });
  }
}
