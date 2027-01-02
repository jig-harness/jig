// Scope: the card of an agent's question in a topic, before the answer, after
// it and later. It is built once for each version that the person reads. What
// happens to the question changes the status line and what stands below the
// controls, so nothing moves under a finger, and the pressed button keeps the
// focus. An ordinary answer takes one press, whose button names it.
import type { DecisionCard } from "@jig/protocol/decision-calls";
import { button, h, paint, setText } from "./dom.ts";
import {
  basis,
  headOf,
  keyedOptions,
  listed,
  optionBody,
  quoted,
  questionOf,
  versions,
} from "./decision-parts.ts";
import {
  effectWords,
  noteWords,
  sentName,
  statusWords,
  waitsTitle,
} from "./decision-words.ts";
import type { LiveState } from "./live-viewer.ts";
import { revealProse } from "./prose.ts";
import {
  canSend,
  type Draft,
  isOutdated,
  type TopicQuestions,
} from "./topic-questions.ts";

const MAX_WORDS = 4_000;

/** A button that says it cannot be pressed, and keeps the focus all the same. */
export function allow(control: HTMLButtonElement, may: boolean): void {
  if (may) control.removeAttribute("aria-disabled");
  else control.setAttribute("aria-disabled", "true");
}

export class DecisionPanel {
  readonly root = h("div", "decision-card question-panel");
  readonly #topics: TopicQuestions;
  readonly #status = h("p", "decision-status");
  readonly #note = h("p", "muted decision-note");
  readonly #below = h("div", "decision-below");
  #waits: HTMLElement | undefined;
  #send = button("", "button primary decision-send");
  #sendText = h("span", "");
  #later = button("");
  #explain = button("");
  #form: HTMLFieldSetElement | undefined;
  #words = h("textarea");
  #sendWords = button("");
  #askId: string | undefined;
  #built = "";

  constructor(topics: TopicQuestions) {
    this.#topics = topics;
    this.#status.setAttribute("role", "status");
    // What stands below is painted anew, so one listener serves its button.
    this.#below.addEventListener("click", ({ target }) => {
      const pressed = target instanceof HTMLElement && target.closest("button");
      if (!pressed || !this.#askId) return;
      this.#topics.showNow(this.#askId);
      this.root.querySelector<HTMLElement>("h2")?.focus();
    });
  }

  update(state: LiveState, askId: string | undefined): void {
    this.#askId = askId;
    const draft = this.#topics.open(askId);
    if (!draft) {
      this.#built = "";
      return;
    }
    const { read, latest } = draft;
    // Words that the Hub no longer gives leave the page too.
    const words = latest?.words ? (read?.words ?? null) : null;
    const built = JSON.stringify([
      askId,
      draft.absent,
      read?.revision,
      read?.digest,
      read?.closedBy,
      words !== null,
    ]);
    if (built !== this.#built) {
      this.#built = built;
      this.#build(draft.absent || !read ? undefined : { ...read, words });
    }
    this.#paint(draft, state.now);
  }

  #build(card: DecisionCard | undefined): void {
    this.#form = undefined;
    this.root.replaceChildren(
      ...(card
        ? this.#parts(card)
        : [h("span", "eyebrow", "Question"), this.#status]),
    );
  }

  #parts(card: DecisionCard): HTMLElement[] {
    this.#waits = undefined;
    const { words, closedBy } = card;
    const heading = h("h2", "", questionOf(card));
    heading.tabIndex = -1;
    const top = h("div", "inbox-line", headOf(card));
    if (!words) return [top, heading, this.#status, this.#below];
    const { call, steps } = words.wording;
    const waits = listed(waitsTitle(card), words.holdsUp);
    this.#waits = waits[0]?.querySelector("h3") ?? undefined;
    return [
      top,
      h(
        "blockquote",
        "inbox-question",
        heading,
        h("p", "muted inbox-why", revealProse(call.why)),
      ),
      this.#status,
      ...waits,
      ...listed("Needed whichever you choose", steps),
      closedBy === null ? this.#choices(card) : this.#reading(card),
      basis(card, words),
      ...(closedBy === null ? [this.#note, this.#press()] : []),
      ...this.#acts(card),
      ...(closedBy === null ? [] : [this.#note]),
      this.#below,
    ];
  }

  #choices({ askId, words }: DecisionCard): HTMLElement {
    const choices = (words ? keyedOptions(words) : []).map(
      ({ key, option }) => {
        const input = h("input");
        input.type = "radio";
        input.name = "topic-answer";
        input.value = key ?? "";
        input.dataset.focus = `option ${key}`;
        input.disabled = key === undefined;
        input.addEventListener("change", () => {
          if (key) this.#topics.pick(askId, key);
        });
        return h(
          "label",
          "answer-option",
          input,
          words && optionBody(words, option),
        );
      },
    );
    this.#form = h("fieldset", "", h("legend", "", "Your answer"), ...choices);
    return h("div", "answer-form", this.#form);
  }

  /** The options of a question that cannot be answered here. */
  #reading({ words }: DecisionCard): HTMLElement {
    return h(
      "div",
      "answer-form",
      h("h3", "", "The options"),
      ...(words ? keyedOptions(words) : []).map(({ option }) =>
        h(
          "div",
          "answer-option answer-read",
          words && optionBody(words, option),
        ),
      ),
    );
  }

  #control(text: string, focus: string, act: (askId: string) => void) {
    const control = button(text);
    control.dataset.focus = focus;
    control.addEventListener("click", () => {
      if (this.#askId && !control.hasAttribute("aria-disabled"))
        act(this.#askId);
    });
    return control;
  }

  #press(): HTMLElement {
    this.#send = this.#control(
      "",
      "send-action",
      (askId) => void this.#topics.answer(askId),
    );
    this.#send.classList.add("primary", "decision-send");
    this.#sendText = h("span", "");
    this.#send.append(this.#sendText);
    return this.#send;
  }

  /** What a person can do instead of an answer. */
  #acts({ closedBy, state, askId }: DecisionCard): HTMLElement[] {
    if (closedBy === "settled" || closedBy === "erased") return [];
    this.#later = this.#control("Later", "later", (id) => {
      const aside = this.#later.dataset.aside === "true";
      void this.#topics.later(id, !aside);
    });
    this.#explain = this.#control(
      "Explain this",
      "explain",
      (id) => void this.#topics.tell(id, "explain"),
    );
    const row = h(
      "div",
      "decision-acts",
      state === "open" && this.#later,
      closedBy !== "repository" && this.#explain,
    );
    return closedBy === null || closedBy === "waits" || closedBy === "newer"
      ? [row, this.#ownWords(askId)]
      : [row];
  }

  #ownWords(askId: string): HTMLElement {
    this.#words = h("textarea");
    this.#words.rows = 3;
    this.#words.maxLength = MAX_WORDS;
    this.#words.dataset.focus = "own-words";
    this.#words.addEventListener("input", () =>
      this.#topics.write(askId, this.#words.value),
    );
    this.#sendWords = this.#control(
      "Send your words",
      "send-words",
      (id) => void this.#topics.tell(id, "words"),
    );
    const summary = h("summary", "", "In your own words");
    summary.dataset.focus = "own-words-fold";
    return h(
      "details",
      "detail-fold decision-words",
      summary,
      h(
        "label",
        "facet-field",
        "The agent reads this. It answers nothing and frees nothing.",
        this.#words,
      ),
      this.#sendWords,
    );
  }

  #paint(draft: Draft, now: number): void {
    setText(this.#status, statusWords(draft, now));
    const { read, latest, pick, sending } = draft;
    if (!read || !latest) return;
    setText(this.#note, noteWords(draft, now));
    if (this.#waits) setText(this.#waits, waitsTitle(latest));
    if (this.#form) {
      this.#form.disabled = sending;
      for (const input of this.#form.querySelectorAll("input"))
        input.checked = input.value !== "" && input.value === pick;
    }
    this.#paintSend(draft);
    const aside = latest.laterUntilMs !== null && latest.laterUntilMs > now;
    this.#later.dataset.aside = String(aside);
    setText(this.#later, aside ? "Bring it back" : "Later");
    allow(this.#later, !sending && latest.state === "open");
    const outdated = isOutdated(draft);
    const tells =
      !sending &&
      !outdated &&
      (latest.closedBy === null ||
        latest.closedBy === "waits" ||
        latest.closedBy === "newer" ||
        latest.closedBy === "protected");
    allow(this.#explain, tells);
    if (this.#words.value !== draft.words) this.#words.value = draft.words;
    allow(this.#sendWords, tells && draft.words.trim() !== "");
    paint(this.#below, this.#after(draft));
  }

  #paintSend(draft: Draft): void {
    const { read, latest, pick } = draft;
    const words = read?.words;
    const chosen =
      words && keyedOptions(words).find(({ key }) => key === pick)?.option;
    const name = chosen && revealProse(chosen.name);
    const answered = latest?.answer;
    const stands =
      answered?.option === pick && answered?.revision === read?.revision;
    const label = !name
      ? "Choose an answer"
      : stands
        ? `${answered?.reported ? "Reported" : "Answered"} “${name}”`
        : draft.seen > 0
          ? `Change to “${name}”`
          : sentName(name);
    setText(this.#sendText, label);
    allow(this.#send, canSend(draft));
  }

  /** What an event adds, below everything that a finger may be on. */
  #after(draft: Draft): HTMLElement[] {
    const { read, latest } = draft;
    if (!read || !latest || latest.closedBy === "settled") return [];
    if (isOutdated(draft))
      return [
        this.#look(`Read version ${latest.revision}`),
        ...(latest.words && read.words ? [versions(read, latest)] : []),
      ];
    if (latest.answerNo > draft.seen)
      return [this.#look("See the answer that counts"), ...quoted(latest)];
    if (read.closedBy !== null && latest.closedBy === null)
      return [this.#look("Answer it now")];
    return [
      ...quoted(latest),
      ...(latest.answer && latest.closedBy === null
        ? [h("p", "muted", effectWords(latest))]
        : []),
    ];
  }

  #look(text: string): HTMLElement {
    const control = button(text);
    control.dataset.focus = "look-now";
    return control;
  }
}
