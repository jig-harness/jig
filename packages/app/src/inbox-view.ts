// Scope: the Inbox. Questions a person owes an answer stay apart from answers
// sent from this page and from items that are settled at their source.
import type {
  ViewerDecision,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { h, link, notice, paint, replaceWithFocus } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import {
  cardHead,
  type Entry,
  entryRow,
  evidence,
  optionField,
  type Origin,
  originOf,
  stageText,
  titleOf,
} from "./inbox-card.ts";
import type { LiveState } from "./live-viewer.ts";
import { answerRepo, type PersonalWrites } from "./personal-write.ts";
import { prose, proseLine } from "./prose.ts";
import { relayHref } from "./routes.ts";
import { SendPanel } from "./send-panel.ts";
import { stable } from "./stable.ts";
import { answerable, orderedOptions } from "./structured-answer.ts";
import { hostText } from "./work-detail.ts";

const PENDING =
  "Waiting for the station to report what it did. This shows only that GitHub has the answer.";

type Group = {
  readonly title: string;
  readonly sign: IconName;
  readonly entries: readonly Entry[];
  /** What the group says when it has nothing, if it stands even then. */
  readonly empty?: string;
  /** Whether the Hub reports such items, so that none of them means zero. */
  readonly known?: boolean;
};

/** Work that waits for a decision while the Hub sends no question for it. */
export function unasked(view: LiveState["view"]): ViewerRowUpdate[] {
  const known = new Set(
    [...(view?.inbox.values() ?? [])]
      .filter(({ category }) => category === "needs-decision")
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

export class InboxView {
  readonly root = h("section", "list-column inbox-list");
  readonly detail = h("aside", "work-detail");
  readonly #writes: PersonalWrites;
  readonly #send: SendPanel;
  #state: LiveState;
  #item: ViewerInboxItem | undefined;
  /** The question that stands open without a choice, kept while it is here so
   * that an answer's receipt is not replaced by the next question. */
  #first: string | undefined;
  /** The Hub has sent a question. One that sends none at all leaves the Inbox
   * as empty as one without an open question. */
  #asks = false;
  readonly #top = h("div", "detail-top");
  readonly #back = link("← All decisions", relayHref("inbox"), "detail-back");
  readonly #stage = h("span", "");
  readonly #origin = h("div", "inbox-origin");
  #optionId: string | undefined;
  #note = h("input");
  #cardKey = "";

  constructor(state: LiveState, writes: PersonalWrites) {
    this.#state = state;
    this.#writes = writes;
    this.#send = new SendPanel(writes);
    this.root.tabIndex = -1;
    this.detail.tabIndex = -1;
    this.detail.setAttribute("aria-label", "Question");
    this.#back.dataset.focus = "close-detail";
  }

  update(
    state: LiveState,
    selected: string | undefined,
    opensFirst = false,
  ): void {
    this.#state = state;
    const cards = [...(state.view?.inbox.values() ?? [])].sort(
      (a, b) => a.createdAtMs - b.createdAtMs,
    );
    this.#asks ||= cards.some(({ category }) => category === "needs-decision");
    const open = cards
      .filter((item) => !this.#writes.answered(item))
      .map((item): Entry => ({ item, stage: "Open" }));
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
    const decision = ({ item }: Entry) => item.category === "needs-decision";
    const questions = open.filter(decision);
    const actions = open.filter((entry) => !decision(entry));
    const entries = [...outcomes, ...questions, ...actions];
    const find = (inboxId: string | undefined) =>
      entries.find(({ item }) => item.inboxId === inboxId);
    if (!find(this.#first))
      this.#first = (questions[0] ?? actions[0])?.item.inboxId;
    const shown = selected ?? (opensFirst ? this.#first : undefined);
    this.#renderList(
      [
        {
          title: "Needs your answer",
          sign: "question",
          entries: questions,
          known: this.#asks,
          empty: this.#asks
            ? "No open requests in this view."
            : "Unknown. The Hub has sent no question, and does not say whether one is open.",
        },
        { title: "Needs your action", sign: "warning", entries: actions },
        {
          title: "Recent outcomes",
          sign: "clock",
          entries: outcomes,
          empty: "Answers you send from this page appear here.",
        },
      ],
      shown,
    );
    this.#renderCard(find(shown), shown, selected !== undefined);
  }

  dispose(): void {
    this.#send.cancel();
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
    paint(
      this.root,
      groups
        .filter(({ entries, empty }) => entries.length || empty)
        .map(({ title, sign, entries, empty, known = true }, index) =>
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
            ...(index ? [] : unaskedLine(unasked(view))),
          ),
        ),
    );
  }

  #renderCard(
    entry: Entry | undefined,
    shown: string | undefined,
    chosen: boolean,
  ): void {
    const item = entry?.item;
    const key = JSON.stringify([shown, item && stable(item)]);
    if (key !== this.#cardKey) {
      const reframed =
        item !== undefined && item.inboxId === this.#item?.inboxId;
      this.#cardKey = key;
      this.#item = item;
      this.#optionId = undefined;
      this.detail.hidden = shown === undefined;
      replaceWithFocus(this.detail, ...this.#card(item, reframed));
    }
    paint(this.#top, chosen ? [this.#back] : []);
    if (item) {
      paint(this.#stage, [stageText(entry.stage)]);
      paint(this.#origin, originOf(item, this.#originOf(item)));
    }
    this.#offer();
  }

  #card(item: ViewerInboxItem | undefined, reframed: boolean): HTMLElement[] {
    const top = this.#top;
    if (!item)
      return [top, notice("This question is no longer in your Inbox.")];
    const title = titleOf(item);
    const why = item.decision?.framing.call.why;
    const read = answerable(item);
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
      ...(reframed ? [notice("The question changed. Choose again.")] : []),
      this.#origin,
      evidence(item),
      ...("fault" in read
        ? [notice(read.fault)]
        : [
            this.#form(read.decision),
            this.#send.root,
            h(
              "p",
              "muted inbox-note",
              icon("checked", 16),
              "You answer as yourself. Nothing is sent until you confirm it.",
            ),
          ]),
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
    const item = this.#item;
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
