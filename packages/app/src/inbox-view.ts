// Scope: the Inbox. Questions a person owes an answer stay apart from answers
// sent from this page and from items that are settled at their source.
import type { ViewerDecision, ViewerInboxItem } from "@jig/protocol/contract";
import {
  h,
  link,
  notice,
  replaceWithFocus,
  sourceLink,
  timestamp,
  words,
} from "./dom.ts";
import type { LiveState } from "./live-viewer.ts";
import { answerRepo, type PersonalWrites } from "./personal-write.ts";
import { relayHref } from "./routes.ts";
import { SendPanel } from "./send-panel.ts";
import { stable } from "./stable.ts";
import { answerable, orderedOptions } from "./structured-answer.ts";

type Entry = { item: ViewerInboxItem; status?: string };
type Option = ViewerDecision["framing"]["call"]["options"][number];

const PENDING =
  "The station has not reported what it did. This shows only that GitHub has the answer.";

function titleOf({ decision, summary }: ViewerInboxItem): string {
  return decision?.framing.call.question ?? summary;
}

function entryRow(entry: Entry, selected: string | undefined): HTMLElement {
  const { item, status } = entry;
  const title = link(
    titleOf(item),
    relayHref("inbox", item.inboxId),
    "record-title",
  );
  title.dataset.focus = item.inboxId;
  const chosen = item.inboxId === selected;
  if (chosen) title.setAttribute("aria-current", "true");
  return h(
    "li",
    `work-row inbox-row${chosen ? " selected" : ""}`,
    h(
      "div",
      "row-main",
      h(
        "div",
        "record-identity",
        h("span", "mono", item.repoId),
        h("span", "", words(item.decision?.framing.class ?? item.category)),
      ),
      title,
    ),
    h(
      "div",
      "row-host",
      status && h("span", "tag", status),
      h("div", "muted", timestamp(item.createdAtMs)),
    ),
  );
}

function optionField(
  option: Option,
  recommended: boolean,
  choose: () => void,
): HTMLElement {
  const input = h("input");
  input.type = "radio";
  input.name = "relay-answer";
  input.value = option.id;
  input.addEventListener("change", choose);
  return h(
    "label",
    "answer-option",
    input,
    h(
      "span",
      "",
      h("strong", "", option.name),
      recommended && h("span", "tag ready", "Recommended"),
      h("span", "", option.summary),
      option.pay.length > 0 &&
        h("span", "muted", `Costs: ${option.pay.join(" · ")}`),
      option.obligation && h("span", "muted", option.obligation),
      option.reversible === false && h("span", "bad", "Cannot be undone"),
    ),
  );
}

function context(decision: ViewerDecision): HTMLElement[] {
  const { call, steps, alreadyDone } = decision.framing;
  return [
    h("p", "", call.why),
    ...(alreadyDone ? [h("p", "muted", "Done so far: ", alreadyDone)] : []),
    ...(steps.length
      ? [
          h("h3", "", "Needed whichever you choose"),
          h("ul", "", ...steps.map((step) => h("li", "", step))),
        ]
      : []),
  ];
}

export class InboxView {
  readonly root = h("section", "list-column inbox-list");
  readonly detail = h("aside", "work-detail");
  readonly #writes: PersonalWrites;
  readonly #send: SendPanel;
  #state: LiveState;
  #item: ViewerInboxItem | undefined;
  #optionId: string | undefined;
  #note = h("input");
  #listKey = "";
  #cardKey = "";

  constructor(state: LiveState, writes: PersonalWrites) {
    this.#state = state;
    this.#writes = writes;
    this.#send = new SendPanel(writes);
    this.root.tabIndex = -1;
    this.detail.tabIndex = -1;
    this.detail.setAttribute("aria-label", "Question");
  }

  update(state: LiveState, selected: string | undefined): void {
    this.#state = state;
    const cards = [...(state.view?.inbox.values() ?? [])].sort(
      (a, b) => a.createdAtMs - b.createdAtMs,
    );
    const open = cards.filter((item) => !this.#writes.answered(item));
    // A question asked again or reworded takes its card back from the old answer.
    const asked = new Set(open.map(({ inboxId }) => inboxId));
    const answers = this.#writes
      .answers()
      .filter(({ item }) => !asked.has(item.inboxId));
    this.#renderList(
      [
        [
          "Needs your answer",
          open.filter(({ category }) => category === "needs-decision"),
        ],
        [
          "Answered here",
          answers.map(({ item, outcome }) => ({
            item,
            status: outcome.state === "sent" ? "Sent" : "Outcome unknown",
          })),
        ],
        [
          "Settled elsewhere",
          open.filter(({ category }) => category !== "needs-decision"),
        ],
      ],
      selected,
    );
    const answered = answers.find(({ item }) => item.inboxId === selected);
    const card =
      answered?.item ?? cards.find(({ inboxId }) => inboxId === selected);
    this.#renderCard(card, selected);
  }

  dispose(): void {
    this.#send.cancel();
  }

  #renderList(
    groups: [string, (ViewerInboxItem | Entry)[]][],
    selected: string | undefined,
  ): void {
    const entries = groups.map(([title, items]): [string, Entry[]] => [
      title,
      items.map((item) => ("item" in item ? item : { item })),
    ]);
    const key = JSON.stringify([
      this.#state.view === undefined,
      selected,
      entries,
    ]);
    if (key === this.#listKey) return;
    this.#listKey = key;
    if (!this.#state.view) {
      replaceWithFocus(this.root, notice("Waiting for the Hub feed."));
      return;
    }
    const sections = entries.flatMap(([title, items], index) =>
      items.length || index === 0
        ? [
            h(
              "section",
              "merge-group",
              h("h2", "", `${title} · ${items.length}`),
              items.length
                ? h(
                    "ul",
                    "work-rows",
                    ...items.map((entry) => entryRow(entry, selected)),
                  )
                : notice("No question is waiting for you."),
            ),
          ]
        : [],
    );
    replaceWithFocus(this.root, ...sections);
  }

  #renderCard(
    item: ViewerInboxItem | undefined,
    selected: string | undefined,
  ): void {
    const key = JSON.stringify([selected, item && stable(item)]);
    if (key !== this.#cardKey) {
      const reframed =
        item !== undefined && item.inboxId === this.#item?.inboxId;
      this.#cardKey = key;
      this.#item = item;
      this.#optionId = undefined;
      this.detail.hidden = selected === undefined;
      replaceWithFocus(this.detail, ...this.#card(item, reframed));
    }
    this.#offer();
  }

  #card(item: ViewerInboxItem | undefined, reframed: boolean): HTMLElement[] {
    const close = link("Close", relayHref("inbox"), "button subtle");
    close.dataset.focus = "close-detail";
    const top = h("div", "detail-top", close);
    if (!item)
      return [top, notice("This question is no longer in your Inbox.")];
    const row = this.#state.view?.rows.get(item.workId);
    const intro = h(
      "div",
      "detail-intro",
      h("p", "mono", `${item.repoId} · ${words(item.category)}`),
      h("h2", "", titleOf(item)),
      item.summary !== titleOf(item) && h("p", "", item.summary),
      h(
        "p",
        "",
        link("Open work", relayHref("work", item.workId), "inline-link"),
        row?.url && sourceLink("Open source", row.url),
      ),
      h("p", "muted", "Asked ", timestamp(item.createdAtMs)),
      reframed && notice("The question changed. Choose again."),
    );
    const read = answerable(item);
    if ("fault" in read) return [top, intro, notice(read.fault)];
    return [top, intro, this.#form(read.decision), this.#send.root];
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
    return h(
      "div",
      "detail-section",
      ...context(decision),
      h(
        "fieldset",
        "facet-group",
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
