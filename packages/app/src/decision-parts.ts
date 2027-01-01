// Scope: how an agent's question in a topic is drawn: its line in the Inbox,
// its options, what it rests on, and two versions of it beside each other. The
// agent's words are shown as the characters they are, and none is a link.
import type { DecisionCard } from "@jig/protocol/decision-calls";
import type { QuestionWords } from "@jig/protocol/topic-calls";
import {
  dateWords,
  dayWords,
  isDayOnly,
  quoteWords,
} from "./decision-words.ts";
import { h, link, timestamp } from "./dom.ts";
import { age } from "./health-model.ts";
import { icon } from "./icons.ts";
import { revealProse } from "./prose.ts";
import { inboxHref, type InboxTab } from "./routes.ts";

export type Option = QuestionWords["wording"]["call"]["options"][number];

const said = (label: string, text: string) =>
  h("small", "", label, revealProse(text));

export const questionOf = ({ words }: Pick<DecisionCard, "words">): string =>
  words ? revealProse(words.wording.call.question) : "Words not shown any more";

export const topicOf = ({
  topicTitle,
}: Pick<DecisionCard, "topicTitle">): string =>
  topicTitle === null ? "Topic without a name" : revealProse(topicTitle);

/** As people say it aloud: D for a decision. */
const numberOf = ({ number }: DecisionCard) => `D${number}`;

export const headOf = (card: DecisionCard): HTMLElement =>
  h("span", "eyebrow", `${numberOf(card)} / ${topicOf(card)}`);

function stageOf({ state, stopped, closedBy, answer }: DecisionCard): string {
  if (closedBy === "settled") return "Ended";
  if (answer?.reported) return "Reported";
  if (answer) return answer.received ? "Received" : "Answered";
  if (closedBy === "protected") return "Protected";
  if (closedBy === "waits") return "Waits";
  if (closedBy !== null) return "Not here";
  return state === "open" && stopped ? "Stops work" : "Open";
}

interface Shown {
  readonly opened: boolean;
  readonly now: number;
  readonly tab: InboxTab;
}

/** The line of a question or a task from a topic in the Inbox. */
export function topicRow(
  row: {
    readonly name: string;
    readonly title: string;
    readonly topic: string;
    readonly stage: string;
    readonly askedAtMs: number;
    /** What the address names. */
    readonly at: string;
  },
  { opened, now, tab }: Shown,
): HTMLElement {
  const title = link("", inboxHref(tab, row.at), "record-title");
  title.append(row.title);
  title.dataset.focus = row.at;
  if (opened) title.setAttribute("aria-current", "true");
  const stage = h("span", "inbox-stage", row.stage);
  stage.dataset.stage = row.stage;
  return h(
    "li",
    `work-row inbox-row${opened ? " selected" : ""}`,
    h(
      "div",
      "inbox-line",
      h("span", "", row.name),
      h(
        "span",
        "",
        ...(isDayOnly(row.askedAtMs)
          ? [h("span", "sr-only", "Asked "), dayWords(row.askedAtMs, now)]
          : [
              age(row.askedAtMs, now),
              h("span", "sr-only", " since it was asked"),
            ]),
      ),
    ),
    h("div", "inbox-line", title, icon("open", 18)),
    h("div", "inbox-line", h("span", "", row.topic), stage),
  );
}

export const questionRow = (card: DecisionCard, shown: Shown): HTMLElement =>
  topicRow(
    {
      name: numberOf(card),
      title: questionOf(card),
      topic: topicOf(card),
      stage: stageOf(card),
      askedAtMs: card.askedAtMs,
      at: card.askId,
    },
    shown,
  );

/** The options in the Hub's order with the key that an answer names. */
export function keyedOptions({
  wording,
  optionKeys,
}: QuestionWords): { key: string | undefined; option: Option }[] {
  const keys = new Map(
    Object.entries(optionKeys).map(([key, id]) => [id, key]),
  );
  return wording.call.options.map((option) => ({
    key: keys.get(option.id),
    option,
  }));
}

export function optionBody(words: QuestionWords, option: Option): HTMLElement {
  const { wording, effects, combinedOptions = {} } = words;
  const { name, summary, pay, keep = [], tag, rightWhen, obligation } = option;
  const nameOf = (id: string) =>
    wording.call.options.find((one) => one.id === id)?.name ?? id;
  const both = combinedOptions[option.id] ?? [];
  const effect = effects[option.id];
  return h(
    "span",
    "",
    h(
      "span",
      "",
      h("strong", "", revealProse(name)),
      option.id === wording.call.recommended && h("em", "", " Recommended"),
    ),
    h(
      "span",
      "agent-words",
      said("", summary),
      both.length > 0 && said("Combines: ", both.map(nameOf).join(" · ")),
      said("Costs: ", pay.join(" · ")),
      keep.length > 0 && said("Keeps: ", keep.join(" · ")),
      rightWhen && said("Right when: ", rightWhen),
      obligation && said("Also needed: ", obligation),
      tag && said("Marked: ", tag),
      effect && said("Then: ", effect),
    ),
    option.reversible === false && h("small", "bad", "Cannot be undone"),
    option.reversible === undefined &&
      h("small", "", "The agent does not say whether this can be undone"),
  );
}

/** Each statement of a version, labelled, in the order of the card. */
function statementsOf(words: QuestionWords): string[] {
  const { wording, holdsUp, effects, act, combinedOptions = {} } = words;
  const { call, steps, alreadyDone, facts = [], interplay = [] } = wording;
  const nameOf = (id: string) =>
    call.options.find((option) => option.id === id)?.name ?? id;
  return [
    `Question: ${call.question}`,
    ...call.options.flatMap((option) => [
      `Option: ${option.name}. ${option.summary}`,
      ...(combinedOptions[option.id]?.length
        ? [
            `${option.name} combines: ${combinedOptions[option.id]?.map(nameOf).join(" · ")}`,
          ]
        : []),
      `Costs of ${option.name}: ${option.pay.join(" · ")}`,
      ...(option.keep?.length
        ? [`Kept with ${option.name}: ${option.keep.join(" · ")}`]
        : []),
      ...(option.rightWhen
        ? [`${option.name} is right when: ${option.rightWhen}`]
        : []),
      ...(option.obligation
        ? [`${option.name} also needs: ${option.obligation}`]
        : []),
      ...(option.tag ? [`${option.name} is marked: ${option.tag}`] : []),
      `${option.name} ${
        option.reversible === undefined
          ? "does not say whether it can be undone"
          : option.reversible
            ? "can be undone"
            : "cannot be undone"
      }`,
      ...(effects[option.id]
        ? [`After ${option.name}: ${effects[option.id]}`]
        : []),
    ]),
    ...(act ? [`What the agent asks for: ${act}`] : []),
    `Recommended: ${call.options.find(({ id }) => id === call.recommended)?.name ?? ""}`,
    `Because: ${call.why}`,
    ...holdsUp.map((text) => `Waits for it: ${text}`),
    ...steps.map((text) => `Needed whichever you choose: ${text}`),
    ...facts.map(({ text, source }) => `Fact: ${text} (${source})`),
    ...interplay.map(({ from, to, text }) => `${from} and ${to}: ${text}`),
    ...(wording.sheet ? [`Sheet: ${wording.sheet}`] : []),
    `Done so far: ${alreadyDone}`,
  ];
}

const SAME_WORDS =
  "The words are the same. What changed is what the question rests on.";

/** What only one of the two versions says, side by side, or one
 * under the other on a phone. */
export function versions(read: DecisionCard, now: DecisionCard): HTMLElement {
  const [before, after] = [read, now].map(({ words }) =>
    words ? statementsOf(words) : [],
  );
  const only = (own: string[] = [], other: string[] = []) =>
    own.filter((text) => !other.includes(text));
  const [gone, come] = [only(before, after), only(after, before)];
  const column = (title: string, texts: readonly string[]) =>
    h(
      "div",
      "",
      h("h3", "", title),
      texts.length
        ? h(
            "ul",
            "agent-words",
            ...texts.map((text) => h("li", "", revealProse(text))),
          )
        : h("p", "muted", "Nothing that the other version leaves out."),
    );
  return gone.length + come.length === 0
    ? h("p", "", SAME_WORDS)
    : h(
        "div",
        "decision-versions",
        column(`Version ${read.revision}, which you read`, gone),
        column(`Version ${now.revision}, now`, come),
      );
}

/** What the question rests on. */
export function basis(
  card: Pick<DecisionCard, "revision" | "askedAtMs">,
  words: QuestionWords,
): HTMLElement {
  const { facts = [], interplay = [], sheet, alreadyDone } = words.wording;
  const lines = [
    ...facts.map(({ text, source }) => `${text} (${source})`),
    ...interplay.map(({ from, to, text }) => `${from} and ${to}: ${text}`),
    ...(sheet ? [`Sheet: ${sheet}`] : []),
  ];
  const summary = h("summary", "", `Evidence · version ${card.revision}`);
  summary.dataset.focus = "evidence";
  return h(
    "details",
    "detail-fold inbox-evidence inbox-plain",
    summary,
    lines.length > 0 &&
      h("ul", "", ...lines.map((text) => h("li", "", revealProse(text)))),
    h("p", "", `Done so far: ${revealProse(alreadyDone)}`),
    h(
      "p",
      "",
      "Asked ",
      isDayOnly(card.askedAtMs)
        ? `on ${dateWords(card.askedAtMs)}`
        : timestamp(card.askedAtMs),
    ),
  );
}

/** The person's message as the agent quoted it, or that there is none. */
export function quoted(card: DecisionCard): HTMLElement[] {
  const said = quoteWords(card);
  return said
    ? [
        h(
          "div",
          "decision-quote",
          h("h3", "", said.title),
          said.quote !== null &&
            h("blockquote", "agent-words", revealProse(said.quote)),
          h("p", "muted", said.source),
        ),
      ]
    : [];
}

/** A heading with the agent's lines below it, where there are any. */
export const listed = (title: string, texts: readonly string[]) =>
  texts.length
    ? [
        h(
          "div",
          "question-steps",
          h("h3", "", title),
          h(
            "ul",
            "agent-words",
            ...texts.map((text) => h("li", "", revealProse(text))),
          ),
        ),
      ]
    : [];
