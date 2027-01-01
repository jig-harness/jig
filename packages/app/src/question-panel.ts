// Scope: answering an agent's question on its Inbox card: the options with
// their costs, what the chosen one leads to, and the press that sends it to the
// Hub. Nothing is chosen in advance, and nothing leaves before the preview.
import type { ViewerDecision, ViewerInboxItem } from "@jig/protocol/contract";
import { button, h, notice, replaceWithFocus } from "./dom.ts";
import {
  asksHub,
  consequences,
  holdsWork,
  hubDecision,
  mayAnswer,
  type Option,
  showsNow,
} from "./hub-question.ts";
import { icon } from "./icons.ts";
import type { LiveState } from "./live-viewer.ts";
import { revealProse } from "./prose.ts";
import type { SentAnswer, SentAnswers } from "./sent-answers.ts";
import { orderedOptions } from "./structured-answer.ts";

const NOTE_MAX = 1_000;
const NO_RIGHT =
  "Your access does not allow an answer here. Someone who may act on this repository has to give it.";
const NOT_LIVE =
  "This page is not live now, so an answer cannot be sent. It can again once Jig is reached.";
const OUTDATED =
  "Jig did not take this answer: the question was answered elsewhere, replaced, or ended since this page showed it. Nothing was recorded.";
const UNKNOWN =
  "Jig’s reply did not arrive, so your answer may or may not be recorded. Sending it again is safe: Jig never records it twice.";

const WHOSE =
  "The words beside a bar are the agent’s. Before you send, the preview says what Jig does with your answer.";

/** An agent's words as the characters they are. */
const said = (label: string, text: string, style = "") =>
  h("small", style, label, revealProse(text));

function optionText(option: Option, suggested: boolean): HTMLElement {
  const { name, summary, pay, keep = [], tag, rightWhen, obligation } = option;
  return h(
    "span",
    "",
    h(
      "span",
      "agent-words",
      h(
        "span",
        "",
        h("strong", "", revealProse(name)),
        suggested && h("em", "", " Suggested"),
      ),
      said("", summary),
      said("Costs: ", pay.join(" · ")),
      keep.length > 0 && said("Keeps: ", keep.join(" · ")),
      rightWhen && said("Right when: ", rightWhen),
      obligation && said("Also needed: ", obligation),
      tag && said("Marked: ", tag),
    ),
    // The page's own words stand outside the bar, where no agent can write.
    holdsWork(option) &&
      h("small", "", "Keeps the work on hold until a person releases it"),
    option.reversible === false && h("small", "bad", "Cannot be undone"),
  );
}

export class QuestionPanel {
  readonly root = h("div", "question-panel");
  readonly #answers: SentAnswers;
  readonly #send = h("section", "send-panel");
  #state: LiveState | undefined;
  #item: ViewerInboxItem | undefined;
  #form: HTMLFieldSetElement | undefined;
  #option: Option | undefined;
  #note = h("input");
  #preview = false;
  #built = "";
  #painted = "";

  constructor(answers: SentAnswers) {
    this.#answers = answers;
    this.#send.setAttribute("aria-live", "polite");
    this.#send.tabIndex = -1;
  }

  get hasDraft(): boolean {
    return this.#option !== undefined && this.#form?.disabled === false;
  }

  /** `item` is the open question while it waits and the Hub has confirmed it. */
  update(state: LiveState, item: ViewerInboxItem | undefined): void {
    this.#state = state;
    const may = item !== undefined && mayAnswer(state, item.repoId);
    const built = item
      ? JSON.stringify([item.inboxId, item.questionDigest, may, !item.decision])
      : "";
    if (built !== this.#built) {
      this.#built = built;
      this.#item = item && asksHub(item) ? item : undefined;
      this.#build(may);
    }
    this.#paint();
  }

  #build(may: boolean): void {
    this.#option = undefined;
    this.#preview = false;
    this.#painted = "";
    this.#form = undefined;
    this.root.replaceChildren(...this.#parts(may));
  }

  #parts(may: boolean): HTMLElement[] {
    const read = this.#item && hubDecision(this.#item);
    if (!read) return [];
    if ("fault" in read) return [notice(read.fault)];
    return [
      h("p", "muted", WHOSE),
      ...this.#steps(read.decision),
      ...(may
        ? [this.#choices(read.decision), this.#send]
        : [this.#reading(read.decision), h("p", "muted", NO_RIGHT)]),
    ];
  }

  #steps({ framing }: ViewerDecision): HTMLElement[] {
    return framing.steps.length === 0
      ? []
      : [
          h(
            "div",
            "question-steps",
            h("h3", "", "Needed whichever you choose"),
            h(
              "ul",
              "agent-words",
              ...framing.steps.map((s) => h("li", "", revealProse(s))),
            ),
          ),
        ];
  }

  /** The options for someone who may only read them. */
  #reading(decision: ViewerDecision): HTMLElement {
    const { recommended } = decision.framing.call;
    return h(
      "div",
      "answer-form",
      h("h3", "", "The options"),
      ...orderedOptions(decision).map((option) =>
        h(
          "div",
          "answer-option answer-read",
          optionText(option, option.id === recommended),
        ),
      ),
    );
  }

  #choices(decision: ViewerDecision): HTMLElement {
    const { recommended } = decision.framing.call;
    const choose = (option: Option) => {
      const input = h("input");
      input.type = "radio";
      input.name = "hub-answer";
      input.value = option.id;
      input.addEventListener("change", () => {
        this.#option = option;
        this.#paint();
      });
      return h(
        "label",
        "answer-option",
        input,
        optionText(option, option.id === recommended),
      );
    };
    this.#note = h("input");
    this.#note.type = "text";
    this.#note.maxLength = NOTE_MAX;
    this.#form = h(
      "fieldset",
      "",
      h("legend", "", "Your answer"),
      ...orderedOptions(decision).map(choose),
      h("label", "facet-field", "Note for the agent (optional)", this.#note),
    );
    return h("div", "answer-form", this.#form);
  }

  #act(
    text: string,
    work: () => void,
    { style = "button", enabled = true } = {},
  ): HTMLButtonElement {
    const control = button(text, style);
    // After Preview the focus is on the way back, so a second press of the
    // same key sends nothing.
    control.dataset.focus = "send-action";
    control.disabled = !enabled;
    control.addEventListener("click", work);
    return control;
  }

  #turn(preview: boolean): void {
    this.#preview = preview;
    this.#paint();
  }

  #paint(): void {
    const item = this.#item;
    const state = this.#state;
    if (!item || !state || !this.#form) return;
    const sent = this.#answers.of(item);
    const row = state.view?.rows.get(item.workId);
    const live = showsNow(state);
    const fate = sent?.fate;
    const open = !fate || fate.state === "refused";
    this.#form.disabled = !open;
    const leads =
      this.#preview && this.#option
        ? consequences(this.#option, item, row)
        : undefined;
    const painted = JSON.stringify([fate, live, this.#option?.id, leads]);
    if (painted === this.#painted) return;
    this.#painted = painted;
    this.#send.toggleAttribute("data-chosen", !open || leads !== undefined);
    replaceWithFocus(
      this.#send,
      ...(open || !sent
        ? this.#offer(item, live, leads)
        : this.#under(sent, live)),
    );
  }

  #offer(
    item: ViewerInboxItem,
    live: boolean,
    leads: readonly string[] | undefined,
  ): HTMLElement[] {
    const option = this.#option;
    const fate = this.#answers.of(item)?.fate;
    const refused =
      fate?.state === "refused" ? [h("p", "form-error", fate.message)] : [];
    const fault = live ? undefined : NOT_LIVE;
    if (option && leads) return this.#confirm(item, option, leads, fault);
    const why = fault ?? (option ? undefined : "Choose an option to continue.");
    const preview = this.#act("Preview answer", () => this.#turn(true), {
      style: "button primary",
      enabled: why === undefined,
    });
    preview.append(icon("arrow", 16));
    return [...refused, ...(why ? [h("p", "muted", why)] : []), preview];
  }

  #confirm(
    item: ViewerInboxItem,
    option: Option,
    leads: readonly string[],
    fault: string | undefined,
  ): HTMLElement[] {
    const note = this.#note.value.trim();
    return [
      h("h3", "", "Confirm your answer"),
      h(
        "div",
        "answer-picked",
        h(
          "div",
          "agent-words",
          h("strong", "", revealProse(option.name)),
          h("p", "", revealProse(option.summary)),
        ),
        note && h("p", "", `Your note: ${revealProse(note)}`),
      ),
      ...leads.map((text) => h("p", "", text)),
      ...(option.reversible === false
        ? [h("p", "bad", "The agent says this cannot be undone.")]
        : []),
      ...(fault ? [h("p", "muted", fault)] : []),
      h(
        "div",
        "detail-actions",
        this.#act("Edit answer", () => this.#turn(false)),
        this.#act(
          "Send answer",
          () => {
            this.#preview = false;
            this.#answers.send(item, option, note);
          },
          { style: "button primary", enabled: !fault },
        ),
      ),
    ];
  }

  /** An answer that was sent and is not recorded, as far as this page knows. */
  #under({ item, option, fate }: SentAnswer, live: boolean): HTMLElement[] {
    const picked = h("strong", "", `You · ${revealProse(option.name)}`);
    if (fate.state === "outdated") return [picked, notice(OUTDATED)];
    if (fate.state !== "unknown") return [picked, h("p", "", "Sending…")];
    return [
      h("h3", "", "Outcome unknown"),
      picked,
      h("p", "", UNKNOWN),
      ...(live ? [] : [h("p", "muted", NOT_LIVE)]),
      this.#act(
        "Send the same answer again",
        () => this.#answers.repeat(item),
        {
          enabled: live,
        },
      ),
    ];
  }
}
