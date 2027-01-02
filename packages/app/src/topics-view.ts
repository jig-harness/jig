// Scope: the page of topics: the list of those that this person may open, one
// topic with its brief, its questions and its journal, and one of its
// questions. A question that waits for this person is answered on the same card
// as in the Inbox. A part that somebody may not read is not there at all.
import type { TopicPage, TopicQuestionRecord } from "@jig/protocol/topic-page";
import { DecisionPanel } from "./decision-panel.ts";
import {
  basis,
  keyedOptions,
  listed,
  optionBody,
  questionOf,
} from "./decision-parts.ts";
import { ABSENT, UNREAD, WAITING, waitsTitle } from "./decision-words.ts";
import { button, focusTarget, h, link, notice, paint, setText } from "./dom.ts";
import { icon } from "./icons.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { revealProse } from "./prose.ts";
import { inboxHref, type Route, topicsHref } from "./routes.ts";
import { type TopicLine, TopicPages, type TopicPart } from "./topic-pages.ts";
import type { TopicQuestions } from "./topic-questions.ts";
import { spoken, topicText } from "./topic-text.ts";
import {
  ARCHIVED,
  datedWords,
  EMPTY,
  LEFT_OUT,
  LEFT_OUT_OPEN,
  leadWords,
  NO_ARCHIVED,
  NO_TOPICS,
  OLD,
  recordWords,
  roleWords,
  settledWords,
  titleWords,
  UNPAGED,
  UNSERVED,
  waitingStage,
  waitingWords,
  whenWords,
} from "./topic-words.ts";

/** A control that is painted anew. One listener on the page serves them all. */
function control(text: string, act: string, may = true): HTMLButtonElement {
  const node = button(text);
  node.dataset.act = act;
  node.dataset.focus = act;
  if (!may) node.setAttribute("aria-disabled", "true");
  return node;
}

/** The parts of the brief that say something, by their names. */
const briefOf = ({ brief }: TopicPage) =>
  brief
    ? (
        [
          ["Next", brief.nextAct],
          ["Owed", brief.owed],
          ["Running", brief.running],
          ["Cautions", brief.cautions],
        ] as const
      ).filter(([, text]) => text.trim() !== "")
    : [];

const stageOf = (word: string) => {
  const stage = h("span", "inbox-stage", word);
  stage.dataset.stage = word;
  return stage;
};

export class TopicsView {
  readonly root = h("section", "list-column inbox-list");
  readonly detail = h("aside", "work-detail");
  readonly #pages: TopicPages;
  readonly #questions: TopicQuestions;
  readonly #card: DecisionPanel;
  readonly #back = link("", topicsHref(), "detail-back");
  readonly #top = h("div", "detail-top", this.#back);
  readonly #news = h("div", "topic-news");
  readonly #head = h("div", "topic-head");
  readonly #brief = h("div", "topic-part");
  readonly #waiting = h("div", "topic-part");
  readonly #settled = h("div", "topic-part");
  readonly #journal = h("div", "topic-part");
  readonly #archiving = h("div", "");
  /** What came of a press. It stands there before, so that it is read out. */
  readonly #said = h("p", "topic-said");
  readonly #foot = h(
    "div",
    "topic-part topic-foot",
    this.#archiving,
    this.#said,
  );
  readonly #status = h("p", "decision-status");
  /** Says below a question that it could not be read again. */
  readonly #old = h("p", "topic-said");
  readonly #record = h("div", "decision-card question-panel");
  #state: LiveState;
  #route: Route = { section: "topics" };
  #opensFirst = false;
  /** The topic that stands open without a choice. */
  #first: string | undefined;
  /** The question whose card stands open. It stays the card after an answer. */
  #asked: { readonly at: string; readonly askId: string } | undefined;
  /** What the topic said of that question when its card was gone. */
  #before: TopicQuestionRecord | undefined;
  /** What the open question was drawn from. */
  #drawn = "";

  constructor(
    state: LiveState,
    viewer: Pick<LiveViewer, "state" | "capacityFrom" | "change">,
    questions: TopicQuestions,
  ) {
    this.#state = state;
    this.#questions = questions;
    this.#pages = new TopicPages(viewer, () => this.#paint());
    this.#card = new DecisionPanel(questions);
    this.root.tabIndex = -1;
    this.detail.tabIndex = -1;
    this.detail.setAttribute("aria-label", "Topic");
    this.#back.dataset.focus = "close-detail";
    for (const node of [this.#status, this.#news, this.#said, this.#old])
      node.setAttribute("role", "status");
    for (const part of [this.root, this.detail])
      part.addEventListener("click", ({ target }) => {
        if (!(target instanceof HTMLElement)) return;
        const pressed = target.closest<HTMLElement>("[data-act]");
        if (pressed && !pressed.hasAttribute("aria-disabled"))
          this.#press(pressed.dataset.act ?? "");
      });
  }

  dispose(): void {
    this.#pages.dispose();
    this.#questions.open(undefined);
  }

  #press(act: string): void {
    const pages = this.#pages;
    if (act === "news") {
      pages.showNews();
      this.detail.querySelector<HTMLElement>("h2")?.focus();
    } else if (act === "newest-topics") {
      pages.showNewestLines();
      this.root.querySelector<HTMLElement>(".record-title")?.focus();
    } else if (act === "more-topics") void pages.moreTopics();
    else if (act === "archive") void pages.archive(true);
    else if (act === "take-back") void pages.archive(false);
    else if (act === "more-settled") void pages.more("settled");
    else if (act === "more-journal") void pages.more("journal");
  }

  update(state: LiveState, route: Route, opensFirst: boolean): void {
    this.#state = state;
    this.#route = route;
    this.#opensFirst = opensFirst;
    this.#look();
    this.#pages.sync(state);
    this.#paint();
  }

  /** The topic in the address, or the first one beside the list. */
  #look(): void {
    const { workId, question, archived = false } = this.#route;
    const { lines } = this.#pages;
    if (!lines?.some(({ topicId }) => topicId === this.#first))
      this.#first = lines?.[0]?.topicId;
    this.#pages.look({
      archived,
      topicId: workId ?? (this.#opensFirst ? this.#first : undefined),
      question,
    });
  }

  #paint(): void {
    this.#look();
    this.#pages.sync(this.#state);
    this.#paintList();
    const active = document.activeElement;
    const isInside = this.detail.contains(active);
    this.#paintDetail();
    // What had the focus may be gone, and then it stays in this topic.
    if (isInside && !this.detail.contains(document.activeElement))
      (
        focusTarget((active as HTMLElement).dataset.focus, this.detail) ??
        this.detail
      ).focus({ preventScroll: true });
  }

  get #shown(): string | undefined {
    return (
      this.#route.workId ??
      (this.#opensFirst ? this.#pages.topic?.topicId : undefined)
    );
  }

  #paintList(): void {
    const { lines, archivedInAll, ahead, moreLines, paging, unread } =
      this.#pages;
    const archived = Boolean(this.#route.archived);
    const other = archived
      ? link("← Topics in use", topicsHref(), "inline-link")
      : link(
          `Archived topics · ${archivedInAll}`,
          topicsHref(undefined, { archived: true }),
          "inline-link",
        );
    other.dataset.focus = "other-topics";
    paint(this.root, [
      ...(archived || archivedInAll > 0 ? [h("p", "topic-switch", other)] : []),
      ...(ahead
        ? [
            control(
              ahead === 1 ? "Show 1 new topic" : `Show ${ahead} new topics`,
              "newest-topics",
            ),
          ]
        : []),
      this.#listed(),
      ...(moreLines
        ? [
            ...this.#unpaged("list"),
            control("Show more topics", "more-topics", paging === undefined),
          ]
        : []),
      // Below everything, where it moves nothing.
      ...(lines && unread ? [notice(OLD)] : []),
    ]);
  }

  /** The topics, or why none stands here. */
  #listed(): HTMLElement {
    const { lines, served } = this.#pages;
    if (!lines) return notice(served ? this.#waits() : UNSERVED);
    if (!lines.length)
      return notice(this.#route.archived ? NO_ARCHIVED : NO_TOPICS);
    const shown = this.#shown;
    return h(
      "ul",
      "inbox-rows",
      ...lines.map((line) => this.#row(line, line.topicId === shown)),
    );
  }

  #row({ topicId, title, waiting, changedAtMs }: TopicLine, opened: boolean) {
    const { archived } = this.#route;
    const name = link(
      titleWords(title),
      topicsHref(topicId, archived ? { archived } : {}),
      "record-title",
    );
    name.dataset.focus = topicId;
    if (opened) name.setAttribute("aria-current", "true");
    const stage = h("span", "inbox-stage", waitingWords(waiting, archived));
    if (waiting && !archived) stage.dataset.stage = "waits";
    return h(
      "li",
      `work-row inbox-row${opened ? " selected" : ""}`,
      h("div", "inbox-line", name, icon("open", 18)),
      h(
        "div",
        "inbox-line",
        h("span", "", `Changed ${whenWords(changedAtMs, this.#state.now)}`),
        stage,
      ),
    );
  }

  /** The way back: from a question to its topic, from a topic to the list. */
  #paintBack(topicId: string | undefined): void {
    const { topic } = this.#pages;
    const { archived } = this.#route;
    const to = topicId && (topic ? titleWords(topic.title) : "Topic");
    if (this.#back.textContent !== `← ${to ?? "Topics"}`)
      this.#back.replaceChildren("← ", to ? h("bdi", "", to) : "Topics");
    this.#back.href = topicsHref(topicId, archived ? { archived } : {});
    this.#back.classList.toggle("topic-back", topicId !== undefined);
  }

  #paintDetail(): void {
    const { topic, absent } = this.#pages;
    const { workId, question } = this.#route;
    const inTopic = question !== undefined && workId !== undefined;
    this.#paintBack(inTopic ? workId : undefined);
    this.detail.hidden = workId === undefined && !topic;
    const at = `${workId}/${question}`;
    if (this.#asked?.at !== at) this.#asked = undefined;
    if (inTopic && !absent) {
      this.#paintQuestion(at);
      return;
    }
    this.#card.update(this.#state, undefined);
    this.#drawn = "";
    if (topic && !absent) this.#paintTopic(topic);
    else this.#hold(notice(absent ? ABSENT : this.#waits()));
  }

  /** Why nothing stands here yet. */
  #waits(): string {
    return this.#pages.unread ? UNREAD : WAITING;
  }

  /** Puts these below the way back, unless they stand there already. */
  #hold(...parts: HTMLElement[]): void {
    const held = [...this.detail.children];
    const next = [this.#top, ...parts];
    if (
      held.length === next.length &&
      held.every(
        (node, index) =>
          node === next[index] || node.outerHTML === next[index]?.outerHTML,
      )
    )
      return;
    this.detail.replaceChildren(...next);
  }

  /** Whether the card is gone and the topic has not said why yet. */
  #asksWhy(): boolean {
    const { record } = this.#pages;
    if (!this.#asked || !this.#questions.open(this.#asked.askId)?.absent) {
      this.#before = undefined;
      return false;
    }
    if (!this.#before && record) {
      this.#before = record;
      this.#pages.soon();
    }
    return record === undefined || record === this.#before;
  }

  #paintQuestion(at: string): void {
    const { record } = this.#pages;
    // Nobody answers in an archived topic, so its question is read only.
    if (record?.archived) this.#asked = undefined;
    if (record?.yours && record.state === "open")
      this.#asked ??= { at, askId: record.askId };
    this.#card.update(this.#state, this.#asked?.askId);
    if (this.#asked) {
      this.#paintAnswerable(this.#asked.askId);
      return;
    }
    if (!record) {
      this.#drawn = "";
      this.#hold(notice(this.#waits()));
      return;
    }
    const chosen =
      record.words &&
      keyedOptions(record.words).find(
        ({ key }) => key !== undefined && key === record.answer?.option,
      )?.option;
    // The role and the revision of the topic change nothing on this page.
    const drawn = JSON.stringify({ ...record, serverTimeMs: 0, revision: 0 });
    if (drawn !== this.#drawn) {
      this.#drawn = drawn;
      this.#record.replaceChildren(...this.#recordParts(record, chosen?.id));
    }
    setText(this.#status, recordWords(record, chosen?.name, this.#state.now));
    this.#old.classList.remove("topic-card-old");
    setText(this.#old, this.#pages.unread ? OLD : "");
    this.#hold(this.#record, this.#old);
  }

  #paintAnswerable(askId: string): void {
    this.#drawn = "";
    if (this.#asksWhy()) {
      this.#hold(notice(this.#waits()));
      return;
    }
    const card = this.#questions.open(askId);
    this.#old.classList.add("topic-card-old");
    this.#old.classList.toggle(
      "topic-card-old-by-list",
      !!this.#pages.lines && this.#pages.unread,
    );
    const unread = this.#pages.unread || this.#questions.unread;
    setText(this.#old, card?.latest && unread ? OLD : "");
    this.#hold(this.#card.root, this.#old);
  }

  /** A question that is not answered here: as it was when it was answered. */
  #recordParts(
    record: TopicQuestionRecord,
    chosen: string | undefined,
  ): HTMLElement[] {
    const { number, topicTitle, words, replacedBy, yours, askId, answer } =
      record;
    const heading = h("h2", "", questionOf(record));
    heading.tabIndex = -1;
    const { archived } = this.#route;
    const next = replacedBy.map((by) => {
      const to = link(
        `D${by}`,
        topicsHref(record.topicId, {
          question: by,
          ...(archived ? { archived } : {}),
        }),
        "inline-link",
      );
      to.dataset.focus = `replaced by ${by}`;
      return to;
    });
    const change =
      yours && answer
        ? link("Change the answer", inboxHref("all", askId), "button")
        : undefined;
    if (change) change.dataset.focus = "change-answer";
    return [
      h(
        "span",
        "eyebrow",
        `D${number} / `,
        h("bdi", "", titleWords(topicTitle)),
      ),
      h(
        "blockquote",
        "inbox-question",
        heading,
        words && h("p", "muted inbox-why", revealProse(words.wording.call.why)),
      ),
      this.#status,
      ...(next.length ? [h("p", "", "Now asked as ", ...next)] : []),
      ...(change ? [change] : []),
      ...(words
        ? [
            ...listed(
              waitsTitle({ answer: answer ? true : null, stopped: false }),
              words.holdsUp,
            ),
            ...listed("Needed whichever you choose", words.wording.steps),
            h(
              "div",
              "answer-form",
              h("h3", "", "The options"),
              ...words.wording.call.options.map((option) =>
                h(
                  "div",
                  `answer-option answer-read${option.id === chosen ? " topic-chosen" : ""}`,
                  option.id === chosen
                    ? h("span", "sr-only", "Chosen: ")
                    : undefined,
                  optionBody(words, option),
                ),
              ),
            ),
            basis(
              { revision: record.wording, askedAtMs: record.askedAtMs },
              words,
            ),
          ]
        : []),
    ];
  }

  #paintTopic(topic: TopicPage): void {
    const { hasNews, unread } = this.#pages;
    paint(this.#news, [
      ...(unread ? [notice(OLD)] : []),
      ...(hasNews ? [control("This topic changed. Show it", "news")] : []),
    ]);
    this.#paintHead(topic);
    this.#paintBrief(topic);
    this.#paintWaiting(topic);
    this.#paintSettled(topic);
    this.#paintJournal(topic);
    this.#paintFoot(topic);
    this.#hold(
      this.#news,
      this.#head,
      this.#brief,
      this.#waiting,
      this.#settled,
      this.#journal,
      this.#foot,
    );
  }

  #paintHead(topic: TopicPage): void {
    const archived = topic.state === "archived";
    const heading = h("h2", "", titleWords(topic.title));
    heading.tabIndex = -1;
    const empty =
      !briefOf(topic).length &&
      !topic.waiting.length &&
      !topic.settled.entries.length &&
      !topic.journal?.entries.length &&
      !topic.leftOut;
    paint(this.#head, [
      h("span", "eyebrow", roleWords(topic)),
      heading,
      h("p", "muted", leadWords(topic, this.#state.now)),
      ...(archived ? [notice(ARCHIVED)] : []),
      ...(empty ? [notice(EMPTY)] : []),
      ...(topic.leftOut
        ? [notice(topic.leftOut === "no-answers" ? LEFT_OUT : LEFT_OUT_OPEN)]
        : []),
    ]);
  }

  /** What the owner can do with the whole topic, below all that it holds. */
  #paintFoot({ role, state }: TopicPage): void {
    const { archiving, said = "" } = this.#pages;
    const archived = state === "archived";
    this.#foot.hidden = role !== "owner";
    const act = control(
      archiving ? "Sending…" : archived ? "Take it back" : "Archive",
      archived ? "take-back" : "archive",
      !archiving,
    );
    // The same place and the same focus, whichever of the two it says.
    act.dataset.focus = "archiving";
    paint(this.#archiving, role === "owner" ? [act] : []);
    setText(this.#said, said);
  }

  #paintBrief(topic: TopicPage): void {
    const rows = this.#state.view?.rows;
    const facts = briefOf(topic);
    this.#part(this.#brief, "Brief", facts.length > 0, () => [
      h(
        "dl",
        "topic-brief",
        ...facts.flatMap(([name, text]) => [
          h("dt", "", name),
          h("dd", "topic-text", ...topicText(text, rows)),
        ]),
      ),
    ]);
  }

  /** One section of the page, which is hidden where it has nothing. The last
   * page of a list takes its button away, and the focus goes to the first line
   * that it brought. */
  #part(
    node: HTMLElement,
    title: string,
    has: boolean,
    content: () => HTMLElement[],
  ): void {
    const lines = () => node.querySelectorAll<HTMLElement>("[data-entry]");
    const before = lines().length;
    const more = '[data-act^="more-"]';
    const isAtMore = document.activeElement?.matches(more);
    const isHere = isAtMore && node.contains(document.activeElement);
    node.hidden = !has;
    paint(node, has ? [h("h3", "", title), ...content()] : []);
    if (isHere && !node.querySelector(more))
      (lines()[before] ?? this.detail).focus({ preventScroll: true });
  }

  #question(
    number: number,
    question: string | null,
    ...below: (HTMLElement | string)[]
  ): HTMLElement {
    const { archived } = this.#route;
    const name = link(
      question === null ? "Words not shown any more" : revealProse(question),
      topicsHref(this.#shown, {
        question: number,
        ...(archived ? { archived } : {}),
      }),
      "topic-question",
    );
    name.dataset.focus = `D${number}`;
    name.dataset.entry = "";
    return h(
      "li",
      "topic-row",
      h("span", "muted", `D${number}`),
      h("div", "", name, h("p", "muted", ...below)),
    );
  }

  #paintWaiting({ waiting, state }: TopicPage): void {
    const archived = state === "archived";
    const { now } = this.#state;
    this.#part(
      this.#waiting,
      `${archived ? "Left open" : "Waits for an answer"} · ${waiting.length}`,
      waiting.length > 0,
      () => [
        h(
          "ul",
          "topic-rows",
          ...waiting.map((line) => {
            const { askId, number, question, askedAtMs, dueAtMs } = line;
            const stage = waitingStage(this.#pages.waitingNow(askId), archived);
            const due =
              dueAtMs === null ? "" : ` · due ${whenWords(dueAtMs, now)}`;
            return this.#question(
              number,
              question,
              ...(stage ? [stageOf(stage), " · "] : []),
              `asked ${whenWords(askedAtMs, now)}${due}`,
            );
          }),
        ),
      ],
    );
  }

  #paintSettled({ settled, settledInAll }: TopicPage): void {
    const { now } = this.#state;
    this.#part(
      this.#settled,
      `Settled · ${settledInAll}`,
      settled.entries.length > 0,
      () => [
        h(
          "ul",
          "topic-rows",
          ...settled.entries.map((line) =>
            this.#question(line.number, line.question, settledWords(line, now)),
          ),
        ),
        ...this.#more("settled", settled.more, "Show earlier answers"),
      ],
    );
  }

  #paintJournal({ journal }: TopicPage): void {
    const { now, view } = this.#state;
    const { entries = [], more = false } = journal ?? {};
    this.#part(this.#journal, "Journal", entries.length > 0, () => [
      h(
        "ol",
        "topic-rows",
        ...entries.map(({ revision, atMs, text }) => {
          const entry = h(
            "li",
            "topic-entry",
            h("p", "muted", datedWords(atMs, now)),
            spoken(text, view?.rows),
          );
          entry.tabIndex = -1;
          entry.dataset.focus = `entry ${revision}`;
          entry.dataset.entry = "";
          return entry;
        }),
      ),
      ...this.#more("journal", more, "Show earlier entries"),
    ]);
  }

  #more(part: TopicPart, more: boolean, text: string): HTMLElement[] {
    return more
      ? [
          ...this.#unpaged(part),
          control(text, `more-${part}`, this.#pages.paging === undefined),
        ]
      : [];
  }

  /** Says above the button that its last press brought nothing. */
  #unpaged(part: TopicPart | "list"): HTMLElement[] {
    if (this.#pages.unpaged !== part) return [];
    const said = notice(UNPAGED);
    said.setAttribute("role", "alert");
    return [said];
  }
}
